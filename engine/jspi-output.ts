import { DirectorySink, type OutputTotals } from './directory-sink';

import { wasm } from './jspi';

/**
 * How long one folder operation may take, and one commit: closing a file copies
 * all of it into place, so that limit is far longer. These are the only stall
 * checks here. The shared-memory helper also has a heartbeat, because there the
 * engine thread is blocked and must learn whether another thread still runs.
 * This sink runs on the engine's own event loop, where a heartbeat would keep
 * beating beside a stalled disk operation and so show nothing.
 */
const LIMITS = { operation: 10 * 60 * 1000, commit: 6 * 60 * 60 * 1000 };

// FS callbacks must return synchronously. Only the enclosing Wasm import may
// suspend. Drain the commands from that syscall before Rust can issue another.
export class JspiOutput {
  private sink: DirectorySink;
  private pending: Array<() => Promise<void>> = [];
  error?: Error;
  private spare: Uint8Array[] = [];
  /** A staging buffer to replace one given to `enqueue`; its old contents are not cleared. */
  buffer(size: number) { return this.spare.pop() ?? new Uint8Array(size); }
  private wrapped = 0;
  /** Every import that can queue disk work is hooked; see direct-output.pre.js. */
  get installed() { return this.wrapped === 7; }

  constructor(root: FileSystemDirectoryHandle, progress?: MessagePort, private limits = LIMITS) {
    this.sink = new DirectorySink(root, progress);
  }

  setTotals(totals?: OutputTotals) { this.sink.totals = totals; }

  /** A write takes over `payload` until the sink has finished with it: stage the next batch in `buffer()`. */
  enqueue(op: string, path: string, position: number, length: number, payload: Uint8Array) {
    if (this.error) throw this.error;
    const bytes = op === 'write' ? payload.subarray(0, length) as Uint8Array<ArrayBuffer> : undefined;
    this.pending.push(async () => {
      const timeout = op === 'close' || op === 'finish' ? this.limits.commit : this.limits.operation;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.sink.perform(op, path, position, length, bytes),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Direct disk output exceeded its time limit before completion')), timeout);
          }),
        ]);
        // Only a finished write gives its buffer back. One that timed out may still be reading it.
        if (bytes) this.spare.push(payload);
      } finally { clearTimeout(timer); }
    });
  }

  private async drain() {
    const batch = this.pending;
    this.pending = [];
    try {
      for (const command of batch) await command();
    } catch (cause) {
      throw this.error = new Error('Could not write extraction destination: ' + (cause instanceof Error ? cause.message : String(cause)));
    }
  }

  wrap = (syscall: (...args: any[]) => number, ioError: number) => {
    this.wrapped++;
    return new wasm.Suspending((...args) => {
      const result = syscall(...args);
      if (!this.pending.length) return result;
      return this.drain().then(() => result, () => ioError);
    });
  };

  async finish() {
    if (this.error) throw this.error;
    await this.drain();
  }

  async abort() {
    this.pending = [];
    await this.sink.abort();
  }
}

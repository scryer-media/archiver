import { DirectorySink, type OutputTotals } from './directory-sink';

import { wasm } from './jspi';

// FS callbacks must return synchronously. Only the enclosing Wasm import may
// suspend. Drain the commands from that syscall before Rust can issue another.
export class JspiOutput {
  private sink: DirectorySink;
  private pending: Array<() => Promise<void>> = [];
  error?: Error;
  installed = false;

  constructor(root: FileSystemDirectoryHandle, progress?: MessagePort) {
    this.sink = new DirectorySink(root, progress);
  }

  setTotals(totals?: OutputTotals) { this.sink.totals = totals; }

  enqueue(op: string, path: string, position: number, length: number, payload: Uint8Array) {
    if (this.error) throw this.error;
    // DirectOutput can reuse its staging buffer several times in one writev.
    const bytes = op === 'write' ? payload.slice(0, length) : undefined;
    this.pending.push(async () => {
      const timeout = op === 'close' || op === 'finish' ? 6 * 60 * 60 * 1000 : 10 * 60 * 1000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.sink.perform(op, path, position, length, bytes),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Direct disk output exceeded its time limit before completion')), timeout);
          }),
        ]);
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
    this.installed = true;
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

import { DirectorySink, type OutputTotals } from './directory-sink';

type Jspi = {
  Suspending: new (fn: (...args: any[]) => number | Promise<number>) => unknown;
  promising: (fn: (pointer: number) => number) => (pointer: number) => Promise<number>;
};
const wasm = WebAssembly as typeof WebAssembly & Jspi;

export function supportsJspi(): boolean {
  return typeof wasm.Suspending === 'function' && typeof wasm.promising === 'function';
}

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

  async run(module: any, request: string): Promise<number> {
    // ccall releases its stack strings when the synchronous call returns.
    // Keep this request alive through all suspensions, including failed writes.
    const bytes = new TextEncoder().encode(request + '\0');
    const input = module._malloc(bytes.length);
    if (!input) throw new Error('Could not allocate the archive request');
    try {
      module.HEAPU8.set(bytes, input);
      return await wasm.promising(module._engine_run)(input);
    } finally { module._free(input); }
  }

  async finish() {
    if (this.error) throw this.error;
    await this.drain();
  }

  async abort() {
    this.pending = [];
    await this.sink.abort();
  }
}

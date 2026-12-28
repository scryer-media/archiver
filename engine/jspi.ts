type Jspi = {
  Suspending: new (fn: (...args: any[]) => number | Promise<number>) => unknown;
  promising: (fn: (pointer: number) => number) => (pointer: number) => Promise<number>;
};
export const wasm = WebAssembly as typeof WebAssembly & Jspi;

// (module (import "e" "f" (func (result i32))) (func (export "r") (result i32) call 0))
const probe = [
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 5, 1, 96, 0, 1, 127,
  2, 7, 1, 1, 101, 1, 102, 0, 0,
  3, 2, 1, 0,
  7, 5, 1, 1, 114, 0, 1,
  10, 6, 1, 4, 0, 16, 0, 11,
];
let working: Promise<boolean> | undefined;

/**
 * Whether a Wasm call really suspends on a promise and resumes with its value.
 * The constructors alone do not show that: a browser can expose them and still
 * refuse to suspend. Every caller has a synchronous path to use instead.
 */
export function supportsJspi(): Promise<boolean> {
  return working ??= (async () => {
    if (typeof wasm.Suspending !== 'function' || typeof wasm.promising !== 'function') return false;
    try {
      const imports = {e: {f: new wasm.Suspending(() => Promise.resolve(7))}};
      const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(probe)), imports as any);
      return await wasm.promising(instance.exports.r as any)(0) === 7;
    } catch { return false; }
  })();
}

export type SuspendingRun = (request: string) => Promise<number>;

/** The engine entry point as a suspending call, or nothing if this loader's export cannot be one. */
export function suspendingRun(module: any): SuspendingRun | undefined {
  let run: (pointer: number) => Promise<number>;
  try { run = wasm.promising(module._engine_run); } catch { return; }
  return async request => {
    // ccall releases its stack strings when the synchronous call returns.
    // Keep this request alive through all suspensions, including failed writes.
    const bytes = new TextEncoder().encode(request + '\0');
    const input = module._malloc(bytes.length);
    if (!input) throw new Error('Could not allocate the archive request');
    try {
      module.HEAPU8.set(bytes, input);
      return await run(input);
    } finally { module._free(input); }
  };
}

type Cache = ReturnType<typeof import('./input').cachedInputReads>;

export class JspiInput {
  private wrapped = 0;
  /** Both read imports are hooked. A loader that hooks fewer keeps the synchronous reads. */
  get installed() { return this.wrapped === 2; }
  /** Leave every read to the original syscall, for a run that cannot suspend. */
  disable() { this.readv = undefined; this.off = true; }
  private off = false;
  private readv?: (args:any[], positioned:boolean) => number | Promise<number> | undefined;

  connect(module:any, read:Cache['read'], cache:Cache) {
    if (this.off) return;
    const fs = module.FS;
    this.readv = (args, positioned) => {
      const [fd, iov, count] = args, stream = fs.getStream(fd);
      if (stream?.stream_ops?.read !== read || cache.metrics.asyncFallback) return;
      // The offset of a positioned read is one 64-bit argument. A loader that
      // splits it into two words has a different argument list: leave it alone.
      if (positioned && (typeof args[3] !== 'bigint' || args.length !== 5)) return;
      const position = positioned ? Number(args[3]) : stream.position;
      const result = args[positioned ? 4 : 3], size = module.HEAPU8.byteLength;
      if (!Number.isSafeInteger(position) || position < 0 || count <= 0 ||
          iov < 0 || iov % 4 || iov + count * 8 > size ||
          result < 0 || result % 4 || result + 4 > size) return;

      // WASI readv may span more windows than fit in the cache. Resume at the
      // same iovec and byte after a refill. FS.read owns progress, errors and
      // cursor updates (pread passes an explicit offset and leaves it alone).
      let index = iov / 4, left = 0, dest = 0, total = 0;
      const end = index + count * 2;
      function next():number | Promise<number> {
        // Take the heap again after every suspension: growing Wasm memory
        // replaces the buffer these views are made over.
        const heap = module.HEAPU8, words = new Uint32Array(heap.buffer);
        try {
          while (left || index < end) {
            if (!left) {
              dest = words[index++];
              left = words[index++];
              if (!left) continue;
            }
            const at = position + total;
            if (at >= stream.node.size) break;
            const pending = cache.prepare(stream.node, at);
            if (pending) return pending.then(next);
            const length = Math.min(left, cache.width - at % cache.width);
            const n = fs.read(stream, heap, dest, length, positioned ? at : undefined);
            total += n;
            if (n < length) break;
            dest += n;
            left -= n;
          }
          words[result / 4] = total;
          return 0;
        } catch (error) {
          if (error instanceof fs.ErrnoError) return (error as {errno:number}).errno;
          throw error;
        }
      }
      return next();
    };
  }

  wrap = (syscall:(...args:any[]) => number, positioned:boolean) => {
    this.wrapped++;
    return new wasm.Suspending((...args) => this.readv?.(args, positioned) ?? syscall(...args));
  };
}

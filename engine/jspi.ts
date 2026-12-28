type Jspi = {
  Suspending: new (fn: (...args: any[]) => number | Promise<number>) => unknown;
  promising: (fn: (pointer: number) => number) => (pointer: number) => Promise<number>;
};
export const wasm = WebAssembly as typeof WebAssembly & Jspi;

export function supportsJspi(): boolean {
  return typeof wasm.Suspending === 'function' && typeof wasm.promising === 'function';
}

export async function runSuspending(module: any, request: string): Promise<number> {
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

type Cache = ReturnType<typeof import('./input').cachedInputReads>;

export class JspiInput {
  installed = false;
  private readv?: (args:any[], positioned:boolean) => number | Promise<number> | undefined;

  connect(module:any, read:Cache['read'], cache:Cache) {
    const fs = module.FS;
    this.readv = (args, positioned) => {
      const [fd, iov, count] = args, stream = fs.getStream(fd);
      if (stream?.stream_ops?.read !== read || cache.metrics.asyncFallback) return;
      const position = positioned ? Number(args[3]) : stream.position;
      const result = args[positioned ? 4 : 3], heap = module.HEAPU8;
      if (!Number.isSafeInteger(position) || position < 0 || count <= 0 ||
          iov < 0 || iov % 4 || iov + count * 8 > heap.byteLength ||
          result < 0 || result % 4 || result + 4 > heap.byteLength) return;

      // WASI readv may span more windows than fit in the cache. Resume at the
      // same iovec and byte after a refill. FS.read owns progress, errors and
      // cursor updates (pread passes an explicit offset and leaves it alone).
      const words = new Uint32Array(heap.buffer);
      let index = iov / 4, left = 0, dest = 0, total = 0;
      const end = index + count * 2;
      function next():number | Promise<number> {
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
    this.installed = true;
    return new wasm.Suspending((...args) => this.readv?.(args, positioned) ?? syscall(...args));
  };
}

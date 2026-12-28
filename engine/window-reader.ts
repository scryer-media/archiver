export interface WindowReader {
  readonly size: number;
  read(file: File, start: number, length: number, previous?: Uint8Array): Uint8Array;
  close(): void;
}

const CACHE_SIZE = 8 * 1024 * 1024;
const HEADER = 16;

// Call from the archive worker only. One request is in flight at a time.
export async function createWindowReader(files: File[], size: number): Promise<WindowReader | undefined> {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined' ||
      typeof Worker === 'undefined' || typeof ReadableStreamBYOBReader === 'undefined') return;
  if (![1024 * 1024, 4 * 1024 * 1024].includes(size)) throw Error('Unsupported window size');
  const shared = new SharedArrayBuffer(HEADER + CACHE_SIZE);
  const state = new Int32Array(shared, 0, HEADER / 4);
  const ids = new Map(files.map((file, i) => [file, i]));
  let worker: Worker;
  try {
    worker = new Worker(new URL('./window-reader.worker.ts', import.meta.url), { type: 'module' });
  } catch { return; }
  let ready = false;
  try {
    ready = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), 5000);
      worker.onmessage = e => { clearTimeout(timer); resolve(e.data === true); };
      worker.onerror = e => { e.preventDefault(); clearTimeout(timer); resolve(false); };
      worker.postMessage({ files, shared, size });
    });
  } catch { /* Synchronous snapshot reads remain available if startup fails. */ }
  if (!ready) { worker.terminate(); return; }
  let next = 0, closed = false;
  function close() {
    if (!closed) worker.terminate();
    closed = true;
  }
  return {
    size, close,
    read(file, start, length, previous) {
      const id = ids.get(file);
      const slot = previous ? previous.byteOffset - HEADER : next;
      if (closed || id === undefined || slot < 0 || slot + size > CACHE_SIZE ||
          length < 1 || length > size || start + length > file.size) throw Error('Invalid read window');
      if (!previous) next += size;
      Atomics.store(state, 0, 0);
      worker.postMessage({ id, start, length, slot });
      const status = Atomics.wait(state, 0, 0, 30000);
      const result = Atomics.load(state, 0);
      if (status === 'timed-out' || result !== 1) {
        close();
        if (result === -2) throw new DOMException('Input no longer exists', 'NotFoundError');
        throw Error(status === 'timed-out' ? 'Input read timed out' : 'Incomplete input read');
      }
      return new Uint8Array(shared, HEADER + slot, length);
    }
  };
}

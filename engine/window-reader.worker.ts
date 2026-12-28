// The synchronous archive worker owns the LRU. Refill only the evicted slot.
let files: File[];
let state: Int32Array;
let slots: Uint8Array;
let scratch: ArrayBuffer;

self.onmessage = async ({ data }) => {
  if (data.shared) {
    files = data.files;
    state = new Int32Array(data.shared, 0, 4);
    slots = new Uint8Array(data.shared, 16);
    scratch = new ArrayBuffer(data.size);
    try {
      const test = new Blob().stream().getReader({ mode: 'byob' });
      test.releaseLock();
      self.postMessage(true);
    } catch { self.postMessage(false); }
    return;
  }

  const { id, start, length, slot } = data;
  let result = -1;
  try {
    const reader = files[id].slice(start, start + length).stream().getReader({ mode: 'byob' });
    try {
      let filled = 0;
      while (filled < length) {
        const { done, value } = await reader.read(new Uint8Array(scratch, filled, length - filled), { min: length - filled });
        if (done || !value?.byteLength) throw Error('Short read');
        // BYOB transfers ownership. Retain the returned backing store for the next read.
        scratch = value.buffer;
        filled += value.byteLength;
      }
      slots.set(new Uint8Array(scratch, 0, length), slot);
      result = 1;
    } finally { reader.releaseLock(); }
  } catch (error) {
    result = error instanceof Error && error.name === 'NotFoundError' ? -2 : -1;
  } finally {
    Atomics.store(state, 0, result);
    Atomics.notify(state, 0);
  }
};
export {};

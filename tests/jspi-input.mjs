import assert from 'node:assert/strict';
import {cachedInputReads} from '../engine/input.ts';
import {JspiInput, supportsJspi} from '../engine/jspi.ts';
import {runWorker} from './lib/zip-worker-harness.mjs';

const W = 4 * 1024 * 1024, boundary = 2 ** 32;
const size = boundary + W + 19;
let releases = 0, reads = 0, sync = 0, fail = false;
const node = {size, contents:{slice(start, end) {
  return {size:end-start, start, stream() {
    return {getReader({mode}) {
      assert.equal(mode, 'byob');
      return {
        async read(view) {
          reads++;
          if (fail) return {done:true};
          const offset = view.byteOffset, length = Math.min(view.byteLength, 131071);
          const value = new Uint8Array(view.buffer.transfer(), offset, length);
          value.fill(start / W % 251);
          return {value};
        },
        async cancel() {},
        releaseLock() { releases++; },
      };
    }};
  }};
}}};
const cache = cachedInputReads({reader:{readAsArrayBuffer(chunk) {
  sync++;
  return new Uint8Array(chunk.size).fill(chunk.start / W % 251).buffer;
}}});
const data = new Uint8Array(32);
const check = (pos, n) => {
  const count = cache.read({node}, data, 0, n, pos);
  assert.equal(count, Math.min(n, size - pos));
  for (let i = 0; i < count; ++i) assert.equal(data[i], Math.floor((pos+i)/W) % 251);
};
assert.equal(cache.prepare(node, size), undefined);
await cache.prepare(node, boundary-5);
await cache.prepare(node, boundary);
check(boundary-5, 13);
assert.equal(cache.metrics.cacheHitBytes, 0);
assert.equal(cache.prepare(node, boundary), undefined);
check(boundary, 13);
assert.equal(cache.metrics.cacheHitBytes, 13);
await cache.prepare(node, size-8);
check(size-8, 25);
assert.equal(cache.metrics.asyncReads, 3);
assert.equal(cache.metrics.reusedBuffers, 1);
assert.equal(cache.metrics.peakCacheBytes, 2*W);
assert.ok(reads > 3);
assert.equal(releases, 3);
assert.equal(sync, 0);
fail = true;
await cache.prepare(node, 0);
check(0, 5);
assert.equal(cache.metrics.asyncFallback, true);
assert.equal(releases, 4);
assert.equal(cache.prepare(node, W), undefined);
check(W, 4);
assert.equal(sync, 2);
assert.match(cache.metrics.asyncFailure, /Incomplete archive input stream/);

// A stream that neither delivers nor fails is given up for the synchronous read.
{
  let cancelled = 0, released = 0, direct = 0;
  const stuck = {size:W, contents:{slice(start, end) {
    return {size:end-start, start, stream() {
      return {getReader() {
        return {read() { return new Promise(() => {}); }, async cancel() { cancelled++; }, releaseLock() { released++; }};
      }};
    }};
  }}};
  const stalled = cachedInputReads({reader:{readAsArrayBuffer(chunk) {
    direct++;
    return new Uint8Array(chunk.size).fill(9).buffer;
  }}}, 5);
  await stalled.prepare(stuck, 0);
  assert.equal(stalled.metrics.asyncFallback, true);
  assert.match(stalled.metrics.asyncFailure, /stalled/);
  assert.deepEqual([cancelled, released], [1, 1]);
  const out = new Uint8Array(3);
  assert.equal(stalled.read({node:stuck}, out, 0, 3, 7), 3);
  assert.deepEqual([...out], [9, 9, 9]);
  assert.equal(direct, 1);
}

// Model the two WASI call signatures even on hosts without JSPI.
const original = WebAssembly.Suspending;
try {
  WebAssembly.Suspending = class { constructor(callback) { return callback; } };
  const input = new JspiInput();
  fail = false;
  const inputs = cachedInputReads({reader:{readAsArrayBuffer(){throw new ErrnoError();}}});
  class ErrnoError extends Error { errno = 29; }
  const stream = {node, position:boundary-4, stream_ops:{read:inputs.read}};
  const heap = new Uint8Array(96), words = new Uint32Array(heap.buffer);
  words.set([42, 0, 42, 6, 53, 5]);
  const FS = {
    ErrnoError, getStream:fd => fd === 7 ? stream : undefined,
    read(s, bytes, dest, length, position) {
      const n = s.stream_ops.read(s, bytes, dest, length, position ?? s.position);
      if (position === undefined) s.position += n;
      return n;
    },
  };
  input.connect({FS, HEAPU8:heap}, inputs.read, inputs);
  const read = input.wrap(() => 8, false), pread = input.wrap(() => 8, true);
  assert.equal(await read(7, 0, 3, 32), 0);
  assert.equal(words[8], 11);
  assert.equal(stream.position, boundary+7);
  assert.deepEqual([...heap.slice(42,48)], [19,19,19,19,20,20]);
  assert.deepEqual([...heap.slice(53,58)], [20,20,20,20,20]);
  assert.equal(await pread(7, 8, 2, BigInt(size-3), 32), 0);
  assert.equal(words[8], 3);
  assert.equal(stream.position, boundary+7);
  assert.equal(read(9, 0, 1, 32), 8);
  fail = true;
  assert.equal(await pread(7, 8, 2, 0n, 32), 29);
  assert.equal(inputs.metrics.asyncFallback, true);
  // A loader that passes the offset as two words is left to the original syscall.
  assert.equal(pread(7, 8, 2, 0, 0, 32), 8);
  assert.equal(input.installed, true);
  const partial = new JspiInput();
  partial.wrap(() => 8, false);
  assert.equal(partial.installed, false, 'one hooked import is not an installed hook');

  // A failed refill after a successful prefix must not replay the first bytes.
  const retry = cachedInputReads({reader:{readAsArrayBuffer(chunk) {
    assert.equal(chunk.start, W);
    return new Uint8Array(chunk.size).fill(1).buffer;
  }}});
  stream.stream_ops.read = retry.read;
  stream.position = W-2;
  input.connect({FS, HEAPU8:heap}, retry.read, retry);
  fail = false;
  await retry.prepare(node, W-2);
  fail = true;
  assert.equal(await read(7, 8, 1, 32), 0);
  assert.equal(retry.metrics.asyncFallback, true);
  assert.equal(stream.position, W+4);
  assert.equal(words[8], 6);
  assert.deepEqual([...heap.slice(42,48)], [0,0,1,1,1,1]);
  assert.equal(read(7, 8, 1, 32), 8, 'subsequent reads use the original syscall');
} finally {
  if (original) WebAssembly.Suspending = original;
  else delete WebAssembly.Suspending;
}

if (!await supportsJspi() || typeof ReadableStreamBYOBReader !== 'function') {
  if (process.env.ARCHIVER_REQUIRE_JSPI) throw Error('This Node runtime cannot suspend WebAssembly');
  console.log('SKIP suspending input in the real worker: this Node runtime cannot suspend WebAssembly');
} else {
  const file = new File([new Uint8Array(2*W+7)], 'test.bin');
  const {result} = await runWorker(file, 'create', {format:'7z'});
  assert.ifError(result.error);
  const metrics = result.metrics.inputReads;
  assert.equal(metrics.asyncFallback, false);
  assert.equal(metrics.asyncReads, 3);
  assert.equal(metrics.reusedBuffers, 1);
  assert.equal(metrics.backingBytes, file.size);
}

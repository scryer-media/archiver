import assert from "node:assert/strict";
import {cachedInputReads} from "../engine/input.ts";

const end = 2 ** 32 + 137;
for (const width of [1 << 20, 4 << 20]) {
  const slab = new SharedArrayBuffer(8 << 20);
  let next = 0, hits = 0, reused = 0;
  const reader = {
    size: width,
    read(file, start, length, previous) {
      const pos = previous?.byteOffset ?? next;
      if (previous) reused++;
      else next += width;
      const out = new Uint8Array(slab, pos, length);
      for (let i = 0; i < Math.min(251,length); i++) out[i] = (file.seed + start + i) % 251;
      for (let n = 251; n < length; n *= 2) out.copyWithin(n, 0, Math.min(n,length-n));
      hits++;
      return out;
    }
  };
  const { read, metrics } = cachedInputReads(null, reader);
  const nodes = [9, 27, 11].map(seed => ({size:end, contents:{seed}}));
  function check(node, offset, n) {
    const data = new Uint8Array(n + 2).fill(255);
    const count = Math.min(n, end - offset);
    assert.equal(read({node}, data, 1, n, offset), count);
    for (let i = 0; i < count; i++) assert.equal(data[i+1], (node.contents.seed + offset + i) % 251);
    assert.equal(data[0], 255);
    assert.equal(data[count + 1], 255);
  }
  check(nodes[0], 0, 4);
  check(nodes[0], 1, 2);
  assert.equal(hits, 1);
  for (let i = 1; i < slab.byteLength / width; i++) check(nodes[0], i*width, 10);
  assert.equal(metrics.peakCacheBytes, slab.byteLength);
  check(nodes[0], end - 1, 1);
  assert.equal(next, slab.byteLength);
  assert.equal(hits, slab.byteLength / width + 1);
  for (let i = 0; i < 24; i++) {
    check(nodes[i%3], end - 140, 142);
    check(nodes[i%3], i * width + width - 4, 10);
    check(nodes[(i+1)%3], i * width + width - 4, 10);
  }
  check(nodes[0], end, 5);
  assert.equal(next, slab.byteLength);
  assert.ok(reused > 50);
  assert.equal(metrics.peakCacheBytes, slab.byteLength);
  assert.throws(() => read({node:nodes[0]},new Uint8Array(4),0,5,0),/Invalid/);
}
console.log("PASS pooled reads, partial tail, source separation, eviction, and 4 GiB boundary");

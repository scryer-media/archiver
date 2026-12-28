import assert from 'node:assert/strict';
import {ZipWriter, BlobWriter, Uint8ArrayReader, configure} from '@zip.js/zip.js';
import {runWorker} from './lib/zip-worker-harness.mjs';

if (!WebAssembly.Suspending || !WebAssembly.promising) {
  console.log('JSPI unavailable in this Node runtime. The helper path runs in zip-links.');
  process.exit(0);
}
configure({useWebWorkers: false});
const payload = Uint8Array.from({length: 2 * 1024 * 1024 + 37}, (_, i) => i % 251);
const zip = new ZipWriter(new BlobWriter());
await zip.add('nested/雪.bin', new Uint8ArrayReader(payload), {compressionMethod: 0});
await zip.add('empty', new Uint8ArrayReader(new Uint8Array()));
const file = new File([await zip.close()], 'test.zip');
const extract = async (testDirectory, outputLimitBytes) =>
  (await runWorker(file, 'extract', {captureDownload:false, testDirectory, outputLimitBytes})).result;

const result = await extract('success', payload.length);
assert.ifError(result.error);
assert.equal(result.metrics.jspi, true);
if (typeof ReadableStreamBYOBReader === 'function') assert.ok(result.metrics.inputReads.asyncReads > 0);
assert.equal(result.savedFiles, 2);
assert.equal(result.writeBudgetUsed, payload.length);
assert.equal(result.stats.peak, 1);
assert.deepEqual(result.stats.files.get('empty'), []);
const parts = result.stats.files.get('nested/雪.bin');
assert.deepEqual(parts.map(p => p.position), [0, 1048576, 2097152]);
for (const {position, bytes} of parts) {
  assert.deepEqual(bytes, payload.slice(position, position + bytes.length));
}
for (const [mode, error] of [['reject', /disk full/], ['commit', /commit failed/], ['existing', /already exists/]]) {
  const failed = await extract(mode);
  assert.match(failed.error, error);
  assert.equal(failed.stats.files.size, 0);
  assert.equal(failed.stats.aborted, mode === 'existing' ? 0 : 1);
}
const limited = await extract('success', payload.length - 1);
assert.equal(limited.outputLimited, true);
assert.equal(limited.stats.writes, 0);

// The worker also has an extraction path without a preliminary list (TAR).
for (const format of ['7z', 'tar']) {
  const source = new File([payload], 'source.bin');
  const created = (await runWorker(source, 'create', {format})).result;
  assert.ifError(created.error);
  const archive = new File([created.files[0].blob], 'archive.' + format);
  const extracted = (await runWorker(archive, 'extract', {format, captureDownload:false, testDirectory:'success'})).result;
  assert.ifError(extracted.error);
  assert.equal(extracted.metrics.jspi, true);
  assert.equal(extracted.stats.peak, 1);
  const output = extracted.stats.files.get('source.bin');
  assert.deepEqual(new Uint8Array(await new Blob(output.map(p => p.bytes)).arrayBuffer()), payload);
}

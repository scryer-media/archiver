import assert from 'node:assert/strict';
import {ZipWriter, BlobWriter, Uint8ArrayReader, configure} from '@zip.js/zip.js';
import {supportsJspi} from '../engine/jspi.ts';
import {runWorker} from './lib/zip-worker-harness.mjs';

// Extraction into a folder has two paths: suspending Wasm imports, and the
// shared-memory helper that every browser without them uses. Both must pass.
const modes = ['helper'];
if (await supportsJspi()) modes.unshift('jspi');
else {
  if (process.env.ARCHIVER_REQUIRE_JSPI) throw Error('This Node runtime cannot suspend WebAssembly');
  console.log('SKIP suspending folder output: this Node runtime cannot suspend WebAssembly');
}
configure({useWebWorkers: false});
const payload = Uint8Array.from({length: 2 * 1024 * 1024 + 37}, (_, i) => i % 251);
const zip = new ZipWriter(new BlobWriter());
await zip.add('nested/雪.bin', new Uint8ArrayReader(payload), {compressionMethod: 0});
await zip.add('empty', new Uint8ArrayReader(new Uint8Array()));
const file = new File([await zip.close()], 'test.zip');

for (const mode of modes) {
  const suspending = mode === 'jspi';
  const run = async (input, op, options) =>
    (await runWorker(input, op, {captureDownload:false, helper:!suspending, ...options})).result;
  const extract = (testDirectory, outputLimitBytes) => run(file, 'extract', {testDirectory, outputLimitBytes});

  const result = await extract('success', payload.length);
  assert.ifError(result.error);
  assert.equal(result.metrics.jspi, suspending);
  if (suspending && typeof ReadableStreamBYOBReader === 'function') assert.ok(result.metrics.inputReads.asyncReads > 0);
  if (!suspending) assert.equal(result.metrics.inputReads.asyncReads, 0);
  assert.equal(result.savedFiles, 2);
  assert.equal(result.writeBudgetUsed, payload.length);
  assert.equal(result.stats.peak, 1);
  assert.deepEqual(result.stats.files.get('empty'), []);
  assert.deepEqual([...result.stats.entries].sort(), ['empty', 'nested/雪.bin']);
  const parts = result.stats.files.get('nested/雪.bin');
  assert.deepEqual(parts.map(p => p.position), [0, 1048576, 2097152]);
  for (const {position, bytes} of parts) {
    assert.deepEqual(bytes, payload.slice(position, position + bytes.length));
  }
  for (const [failure, error] of [['reject', /disk full/], ['commit', /commit failed/], ['existing', /already exists/]]) {
    const failed = await extract(failure);
    assert.match(failed.error, error, mode + ' ' + failure);
    assert.equal(failed.stats.files.size, 0);
    assert.equal(failed.stats.aborted, failure === 'existing' ? 0 : 1);
    // The file whose write or commit failed was created empty first. It must not be left behind.
    assert.equal(failed.stats.entries.size, 0, mode + ' ' + failure + ' left ' + [...failed.stats.entries]);
    assert.equal(failed.stats.removed, failure === 'existing' ? 0 : 1);
  }
  const limited = await extract('success', payload.length - 1);
  assert.equal(limited.outputLimited, true);
  assert.equal(limited.stats.writes, 0);
  assert.equal(limited.stats.entries.size, 0);

  // The worker also has an extraction path without a preliminary list (TAR).
  for (const format of ['7z', 'tar']) {
    const source = new File([payload], 'source.bin');
    const created = (await runWorker(source, 'create', {format})).result;
    assert.ifError(created.error);
    const archive = new File([created.files[0].blob], 'archive.' + format);
    const extracted = await run(archive, 'extract', {format, testDirectory:'success'});
    assert.ifError(extracted.error);
    assert.equal(extracted.metrics.jspi, suspending);
    assert.equal(extracted.stats.peak, 1);
    const output = extracted.stats.files.get('source.bin');
    assert.deepEqual(new Uint8Array(await new Blob(output.map(p => p.bytes)).arrayBuffer()), payload);
  }
  console.log('PASS folder extraction through ' + mode + ': ordering, failed write, failed commit, existing file, limit, 7z and TAR');
}

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runWorker} from './lib/zip-worker-harness.mjs';

const payload = await readFile(new URL('./fixtures/compatibility/payload.bin', import.meta.url));
const source = new File([payload], 'payload.bin');
const creation = {blockSize: 4096, recoveryBlocks: 4};

async function run(op, files, options = {}) {
  const {result} = await runWorker(files[0], op, {files, format: 'par2', ...options});
  assert.equal(result.error, undefined, result.error);
  return result;
}

// Large slices can split the encode into stripes. The worker has no OS threads.
const large = new File(Array(64).fill(payload), 'large.bin');
for (const settings of [{blockSize: 262144, recoveryBlocks: 8}, {}]) {
  const set = await run('create', [large], {creation: settings});
  const volumes = set.files.map(({name, blob}) => new File([blob], name));
  assert.ok(volumes.some(file => file.name.endsWith('.par2')));
  assert.equal((await run('verify', [large, ...volumes])).complete, true);
}

const created = await run('create', [source], {creation});
const parity = created.files.map(({name, blob}) => new File([blob], name));
assert.ok(parity.some(file => file.name === 'recovery.par2'));
assert.ok(parity.some(file => file.name.endsWith('.par2') && file.name.includes('.vol')));
assert.ok(parity.every(file => file.name.endsWith('.par2')));
assert.equal((await run('verify', [source, ...parity])).complete, true);

const bytes = Buffer.from(payload);
bytes[2050] ^= 255;
const damaged = new File([bytes], source.name);
assert.equal((await run('verify', [damaged, ...parity])).complete, false);
const repaired = await run('repair', [damaged, ...parity]);
assert.equal(repaired.complete, true);
assert.deepEqual(repaired.files.map(file => file.name), [source.name]);
assert.deepEqual(Buffer.from(await repaired.files[0].blob.arrayBuffer()), payload);

const combined = await run('create', [source], {
  format: '7z', creation: {...creation, codec: 'lzma2', protection: 'par2'},
});
const protectedFiles = combined.files.map(({name, blob}) => new File([blob], name));
assert.ok(protectedFiles.some(file => file.name === 'archive.7z'));
assert.ok(protectedFiles.some(file => file.name === 'recovery.par2'));
assert.equal((await run('verify', protectedFiles)).complete, true);

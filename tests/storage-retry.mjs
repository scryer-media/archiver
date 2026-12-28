import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import ts from '@typescript/typescript6';

const code = ts.transpileModule(await readFile(new URL('../engine/storage.ts', import.meta.url), 'utf8'), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS}}).outputText;
const missing = () => new DOMException('Missing', 'NotFoundError');
const stored = new Set(), held = new Map();
let busy = false, unavailable = false, scans = 0, clock = 0;
const root = {
  async removeEntry(name) {
    if (busy) throw new DOMException('Busy', 'NoModificationAllowedError');
    if (!stored.delete(name)) throw missing();
  },
  async *entries() { scans++; for (const name of [...stored]) yield [name, {}]; },
};
const locks = {async request(name, options, run = options) {
  if (options.ifAvailable && held.has(name)) return run(null);
  held.set(name, true);
  try { return await run({name}); } finally { held.delete(name); }
}};
const exports = {};
vm.runInNewContext(code, {
  exports, Promise, Error, Math, crypto: webcrypto,
  navigator: {locks, storage: {getDirectory: async () => { if (unavailable) throw Error('Storage is unavailable'); return root; }}},
  // Each wait moves this clock on by what was asked for, so the 30 second limit takes no real time.
  performance: {now: () => clock}, setTimeout: (callback, delay) => { clock += delay; queueMicrotask(callback); },
});
const {acquireStorageLease, removeStorage, sweepAbandonedStorage} = exports;
const abandoned = () => { const name = 'archive-native-' + webcrypto.randomUUID(); stored.add(name); return name; };

abandoned();
await sweepAbandonedStorage();
assert.equal(stored.size, 0);
await sweepAbandonedStorage();
assert.equal(scans, 1, 'One look per page while every job cleans up after itself');

const other = await acquireStorageLease(); // live results of another tab
stored.add(other.name);
for (const failure of ['busy', 'unavailable']) {
  const lease = await acquireStorageLease(), before = scans;
  stored.add(lease.name);
  if (failure === 'busy') busy = true; else unavailable = true;
  assert.equal(await removeStorage(lease), false);
  busy = unavailable = false;
  assert.ok(stored.has(lease.name));
  await sweepAbandonedStorage();
  assert.deepEqual([...stored], [other.name], 'The next operation must remove storage that was ' + failure + ', and only that');
  await sweepAbandonedStorage();
  assert.equal(scans, before + 1);
}
assert.equal(await removeStorage(other), true);
console.log('PASS storage the browser would not release is removed before the next operation');

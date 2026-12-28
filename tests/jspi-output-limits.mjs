import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import ts from '@typescript/typescript6';
import {loadDirectorySink} from './lib/zip-worker-harness.mjs';
import {createTestDirectory} from './lib/test-directory.mjs';

const sinks = await loadDirectorySink();
const code = ts.transpileModule(await readFile(new URL('../engine/jspi-output.ts', import.meta.url), 'utf8'), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS}}).outputText;
const delays = [], exports = {};
vm.runInNewContext(code, {
  exports, Promise, Error,
  // Suspending is only a wrapper for the browser here; the test calls the hooked import itself.
  require: name => ({'./directory-sink': sinks, './jspi': {wasm: {Suspending: class { constructor(run) { return run; } }}}})[name],
  setTimeout: (callback, delay) => { delays.push(delay); return setTimeout(callback, delay); }, clearTimeout,
});
const {JspiOutput} = exports;

/** A folder whose first file never finishes `stalled`, the way a disconnected disk behaves. */
function folder(stalled) {
  const {directory, stats} = createTestDirectory('success');
  const getFileHandle = directory.getFileHandle;
  directory.getFileHandle = async (...args) => {
    const handle = await getFileHandle(...args), createWritable = handle.createWritable;
    handle.createWritable = async () => ({...await createWritable(), [stalled]: () => new Promise(() => {})});
    return handle;
  };
  return {directory, stats};
}
const hour = 60 * 60 * 1000;
for (const [stalled, limits, expected] of [
  ['write', {operation: 1, commit: hour}, [1, 1]],
  ['close', {operation: hour, commit: 1}, [hour, hour, 1]],
]) {
  delays.length = 0;
  const {directory, stats} = folder(stalled), output = new JspiOutput(directory, undefined, limits);
  let command = () => {};
  const batch = new Uint8Array(1);
  const syscall = output.wrap(() => { command(); return 0; }, 29);
  command = () => { output.enqueue('open', 'a.bin', 0, 0, new Uint8Array()); output.enqueue('write', 'a.bin', 0, 1, batch); };
  let result = await syscall();
  if (stalled === 'close') {
    assert.equal(result, 0);
    command = () => output.enqueue('close', 'a.bin', 0, 0, new Uint8Array());
    result = await syscall();
  }
  assert.equal(result, 29, 'A stalled ' + stalled + ' must fail the system call');
  assert.match(output.error.message, /exceeded its time limit/);
  assert.deepEqual(delays, expected, 'Commits and other operations have their own limits');
  // Nothing may be queued after it, and the file that never finished is removed.
  assert.throws(() => output.enqueue('open', 'b.bin', 0, 0, new Uint8Array()), /time limit/);
  await assert.rejects(output.finish(), /time limit/);
  assert.equal(output.buffer(1) === batch, stalled === 'close', 'A write that timed out may still be reading its buffer');
  await output.abort();
  assert.equal(stats.aborted, 1);
  assert.equal(stats.entries.size, 0);
}
{
  delays.length = 0;
  const {directory} = createTestDirectory('success'), output = new JspiOutput(directory);
  output.enqueue('open', 'a.bin', 0, 0, new Uint8Array());
  output.enqueue('close', 'a.bin', 0, 0, new Uint8Array());
  await output.finish();
  assert.deepEqual(delays, [hour / 6, 6 * hour], 'Default limits');
}
{
  // One system call can queue several batches. Each keeps its buffer until its own write has finished.
  const writes = [], waiting = [];
  const arrive = write => waiting.length ? waiting.shift()(write) : writes.push(write);
  const next = () => writes.length ? Promise.resolve(writes.shift()) : new Promise(resolve => waiting.push(resolve));
  const {directory} = createTestDirectory('success'), getFileHandle = directory.getFileHandle;
  directory.getFileHandle = async (...args) => {
    const handle = await getFileHandle(...args), createWritable = handle.createWritable;
    handle.createWritable = async () => ({...await createWritable(), write: bytes => new Promise(finish => arrive({bytes, finish}))});
    return handle;
  };
  const output = new JspiOutput(directory), first = output.buffer(4);
  let second;
  const syscall = output.wrap(() => {
    output.enqueue('open', 'a.bin', 0, 0, new Uint8Array());
    first.fill(1);
    output.enqueue('write', 'a.bin', 0, 4, first);
    second = output.buffer(4);
    second.fill(2);
    output.enqueue('write', 'a.bin', 4, 3, second);
    return 0;
  }, 29);
  const result = syscall();
  const one = await next();
  assert.notEqual(second, first);
  assert.equal(one.bytes.buffer, first.buffer, 'The batch is handed over without a copy');
  const staged = output.buffer(4);
  assert.ok(staged !== first && staged !== second, 'A buffer that is still being written cannot stage a batch');
  staged.fill(3);
  assert.deepEqual([...one.bytes], [1, 1, 1, 1]);
  one.finish();
  const two = await next();
  assert.deepEqual([...two.bytes], [2, 2, 2]);
  assert.equal(output.buffer(4), first, 'A finished write returns its buffer');
  two.finish();
  assert.equal(await result, 0);
  assert.equal(output.buffer(4), second);
}
console.log('PASS stalled suspending folder output: write and commit limits, failed system call, cleanup, buffer ownership');

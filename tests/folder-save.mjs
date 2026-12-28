import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import ts from '@typescript/typescript6';
import * as folderSave from '../src/folder-save.ts';
const {saveToNewFolder} = folderSave;

const fail = name => new DOMException(name, name);
// A folder on a disk that ignores case and Unicode form, as macOS and Windows disks do.
const key = name => name.normalize('NFC').toLowerCase();
class Folder {
  children = new Map();
  constructor(name = 'picked') { this.name = name; }
  async entry(name, kind, make, create) {
    const found = this.children.get(key(name));
    if (found && !(found instanceof kind)) throw fail('TypeMismatchError');
    if (found) return found;
    if (!create) throw fail('NotFoundError');
    const made = make();
    this.children.set(key(name), made);
    return made;
  }
  getDirectoryHandle(name, options) { return this.entry(name, Folder, () => new Folder(name), options?.create); }
  getFileHandle(name, options) { return this.entry(name, Entry, () => new Entry(name), options?.create); }
  async removeEntry(name, options) {
    if (this.stuck) throw fail('NoModificationAllowedError');
    assert.equal(options?.recursive, true);
    if (!this.children.delete(key(name))) throw fail('NotFoundError');
  }
  tree(prefix = '') {
    return [...this.children.values()].flatMap(child => child instanceof Folder
      ? [prefix + child.name + '/', ...child.tree(prefix + child.name + '/')] : [prefix + child.name + '=' + child.text]);
  }
}
class Entry {
  text = '';
  constructor(name) { this.name = name; }
  async createWritable() {
    const parts = [];
    return new WritableStream({write: chunk => { parts.push(chunk); }, close: async () => { this.text = await new Blob(parts).text(); }});
  }
}
const file = (name, text = name) => ({name, blob: new Blob([text])});
const broken = name => ({name, blob: {stream: () => new ReadableStream({pull(controller) { controller.error(Error('storage was lost')); }})}});

{
  const parent = new Folder(), steps = [];
  const name = await saveToNewFolder(parent, 'photos', [file('a.txt', '1'), file('sub/雪.txt', '2')], ['empty', 'sub/none/'], index => steps.push(index));
  assert.equal(name, 'photos');
  assert.deepEqual(steps, [0, 1]);
  assert.deepEqual(parent.tree().sort(), ['photos/', 'photos/a.txt=1', 'photos/empty/', 'photos/sub/', 'photos/sub/none/', 'photos/sub/雪.txt=2']);
  // Neither a folder nor a file that already has the name is reused.
  assert.equal(await saveToNewFolder(parent, 'photos', [file('b')], []), 'photos (2)');
  await parent.getFileHandle('notes', {create: true});
  assert.equal(await saveToNewFolder(parent, 'notes', [file('b')], []), 'notes (2)');
}
for (const [names, directories, message] of [
  [['Case.bin', 'case.bin'], [], /aliases/],
  [['résumé', 're\u0301sume\u0301'], [], /aliases/],
  [['Folder/a', 'folder/b'], [], /aliases/],
  [['a'], ['A'], /aliases/],
  [['same', 'same'], [], /Duplicate/],
  [['node', 'node/child'], [], /share the path/],
  [['node'], ['node'], /share the path/],
  [['../up'], [], /Unsafe/],
  [['a'], ['/abs'], /Unsafe/],
]) {
  const parent = new Folder();
  await assert.rejects(saveToNewFolder(parent, 'x', names.map(name => file(name)), directories), message, names.join());
  assert.deepEqual(parent.tree(), [], names.join() + ' must be refused before anything is written');
}
{
  const parent = new Folder();
  await assert.rejects(saveToNewFolder(parent, 'x', [file('a'), broken('b')], []), /^Error: storage was lost$/);
  assert.deepEqual(parent.tree(), [], 'A failed save must remove the folder it made');
  parent.stuck = true;
  await assert.rejects(saveToNewFolder(parent, 'x', [broken('b')], []), /storage was lost; could not remove the partial folder x/);
}

// The queue: empty folders are saved, and clearing never deletes files that are still being saved.
const code = ts.transpileModule(await readFile(new URL('../src/queue.ts', import.meta.url), 'utf8'), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS}}).outputText;
const exports = {}, parent = new Folder();
let pick;
vm.runInNewContext(code, {
  exports, performance, setInterval, clearInterval, Promise, Error, Map, Set, Array,
  window: {showDirectoryPicker: () => new Promise((resolve, reject) => { pick = {resolve, reject}; })},
  require: name => ({
    './folder-save': folderSave, './archive-groups': {archiveStem: () => 'set', recoveryName: () => false},
    './browser': {canPickFolder: () => true}, './progress': {ProgressTracker: class {}, duration: String},
    './icons': {}, './scroll-more': {loadOnScroll() {}, moreLine: () => ''}, './tool-engine': {}, './zip-download': {},
    '../engine/output-budget': {}, './recovery': {}, './expansion': {},
  })[name] ?? assert.fail('Unexpected import ' + name),
});
const notices = [], host = {addEventListener() {}, querySelector: () => null, querySelectorAll: () => []};
const queue = new exports.ExtractionQueue(host, {svg: () => '', esc: text => text, size: String, streaming: () => false, notice: text => notices.push(text)});
let disposed = 0;
const job = {id: 1, name: 'set.zip', state: 'done', size: 1, volumes: 1, recovery: 0, files: [], options: {}, outputs: [file('a', '1'), file('b', '2')], directories: ['empty'], engine: {dispose: async () => { disposed++; return true; }}};
queue.jobs.push(job);
let saving = queue.saveAll(job);
pick.reject(fail('AbortError'));
await saving;
assert.equal(job.saving, undefined, 'Closing the picker leaves the job as it was');
saving = queue.saveAll(job);
queue.clearFinished();
assert.equal(disposed, 0, 'Clearing during a save must keep the storage the save reads');
pick.resolve(parent);
await saving;
assert.deepEqual(notices, []);
assert.deepEqual(parent.tree(), ['set/', 'set/empty/', 'set/a=1', 'set/b=2']);
assert.match(job.detail, /2 files saved to picked\/set/);
queue.clearFinished();
assert.equal(disposed, 1);
assert.equal(queue.empty, true);
console.log('PASS saving to a new folder: empty folders, aliases, collisions, failed saves removed, and clearing during a save');

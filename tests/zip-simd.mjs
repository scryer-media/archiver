import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import create from '../public/engine/archive-engine.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const signatures = {LOCAL: 0x04034b50, EOCD: 0x06054b50, EOCD64: 0x06064b50};
const word = value => [value & 255, value >> 8 & 255, value >> 16 & 255, value >>> 24];

// 1. The vector scanner itself, built alone from its source file, against every four-byte window.
async function scanner(work) {
  const which = spawnSync('rustup', ['which', 'rustc'], {cwd: join(root, 'engine'), encoding: 'utf8'});
  const rustc = which.status === 0 ? which.stdout.trim() : 'rustc';
  const target = spawnSync(rustc, ['--print', 'target-libdir', '--target', 'wasm32-unknown-unknown'], {encoding: 'utf8'});
  if (target.status !== 0 || !existsSync(target.stdout.trim())) return;
  const source = join(work, 'scan.rs'), wasm = join(work, 'scan.wasm');
  await writeFile(source, `
#[path = ${JSON.stringify(join(root, 'engine/src/zip_reader/simd.rs'))}]
mod simd;
static mut INPUT: [u8; 8192] = [0; 8192];
static mut FOUND: [u32; 8192] = [0; 8192];
#[no_mangle] pub extern "C" fn input() -> *mut u8 { &raw mut INPUT as *mut u8 }
#[no_mangle] pub extern "C" fn found() -> *const u32 { &raw const FOUND as *const u32 }
// As signature_offsets in zip_reader.rs: candidates from the scanner, then the whole signature.
#[no_mangle] pub extern "C" fn scan(length: usize, signature: u32) -> usize {
    let bytes = unsafe { std::slice::from_raw_parts(&raw const INPUT as *const u8, length) };
    let found = simd::pk_offsets(bytes)
        .filter(|&at| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) == signature);
    let mut count = 0;
    for at in found {
        unsafe { (&raw mut FOUND as *mut u32).add(count).write(at as u32) };
        count += 1;
    }
    count
}
`);
  const built = spawnSync(rustc, ['--edition', '2021', '--crate-type', 'cdylib', '--target', 'wasm32-unknown-unknown', '-O', '-C', 'target-feature=+simd128', '-o', wasm, source], {encoding: 'utf8'});
  assert.equal(built.status, 0, built.stderr);
  const {instance: {exports}} = await WebAssembly.instantiate(await readFile(wasm));
  return (bytes, signature) => {
    new Uint8Array(exports.memory.buffer, exports.input(), 8192).fill(0x50).set(bytes);
    const count = exports.scan(bytes.length, signature);
    return [...new Uint32Array(exports.memory.buffer, exports.found(), count)];
  };
}
function scalar(bytes, signature) {
  const found = [], pattern = word(signature);
  for (let at = 0; at + 4 <= bytes.length; at++) if (pattern.every((byte, index) => bytes[at + index] === byte)) found.push(at);
  return found;
}
const work = await mkdtemp(join(tmpdir(), 'archiver-zip-simd-'));
try {
  const scan = await scanner(work);
  if (!scan) console.log('SKIP ZIP vector scanner on its own: no Rust compiler with the wasm32-unknown-unknown target');
  else {
    let compared = 0;
    const check = bytes => {
      for (const [name, signature] of Object.entries(signatures)) {
        assert.deepEqual(scan(bytes, signature), scalar(bytes, signature), `${name} in ${bytes.length} bytes: ${bytes.slice(0, 80)}`);
        compared++;
      }
    };
    for (let length = 0; length <= 67; length++) {
      for (const fill of [0, 0x50, 0x4b]) {
        check(new Uint8Array(length).fill(fill));
        // One signature at every position, so at every lane, across every block edge and cut off by the end.
        for (let at = 0; at < length; at++) {
          const bytes = new Uint8Array(length).fill(fill);
          bytes.set(word(signatures.EOCD).slice(0, length - at), at);
          check(bytes);
        }
      }
      for (const phase of [0, 1, 2, 3]) check(Uint8Array.from({length}, (_, index) => word(signatures.LOCAL)[(index + phase) % 4]));
      for (const phase of [0, 1]) check(Uint8Array.from({length}, (_, index) => [0x50, 0x4b][(index + phase) % 2]));
    }
    // Longer inputs made only of signature bytes, from a fixed sequence.
    let state = 1;
    const next = () => (state = Math.imul(state, 1103515245) + 12345 >>> 0) >>> 16;
    for (let round = 0; round < 200; round++) check(Uint8Array.from({length: 4000 + round}, () => [0x50, 0x4b, 5, 6, 3, 4][next() % 6]));
    console.log(`PASS ZIP vector scanner against every window: ${compared} comparisons`);
  }
} finally { await rm(work, {recursive: true, force: true}); }

// 2. The two shipped engines, vector and scalar, on the same archives.
const open = async suffix => {
  const module = await create({wasmBinary: await readFile(join(root, `public/engine/archive_engine${suffix}.wasm`)), print() {}, printErr() {}});
  module.FS.mkdir('/input');
  return bytes => {
    module.FS.writeFile('/input/a.zip', bytes);
    const pointer = module.ccall('engine_run', 'number', ['string'], [JSON.stringify({op: 'list', format: 'zip', paths: ['/input/a.zip'], password: ''})]);
    try { return JSON.parse(module.UTF8ToString(pointer)); } finally { module._engine_free(pointer); }
  };
};
const vector = await open(''), plain = await open('-scalar');
/** One empty stored member with a central directory; `comment` follows the end record. `start` counts bytes placed ahead. */
function zip(comment, declared = comment.length, start = 0) {
  const name = new TextEncoder().encode('a.txt'), short = value => [value & 255, value >> 8];
  const common = [...short(0), ...short(0), ...short(0), ...short(0x21), ...word(0), ...word(0), ...word(0), ...short(name.length), ...short(0)];
  const local = [...word(signatures.LOCAL), ...short(20), ...common, ...name];
  const central = [...word(0x02014b50), ...short(20), ...short(20), ...common, ...short(0), ...short(0), ...short(0), ...word(0), ...word(start), ...name];
  const end = [...word(signatures.EOCD), ...short(0), ...short(0), ...short(1), ...short(1), ...word(central.length), ...word(start + local.length), ...short(declared)];
  return Uint8Array.from([...local, ...central, ...end, ...comment]);
}
let opened = 0;
const same = (bytes, label) => {
  const result = vector(bytes);
  assert.deepEqual(result, plain(bytes), label);
  return result;
};
for (let length = 0; length <= 66; length++) {
  const decoy = Array.from({length}, (_, index) => word(signatures.EOCD)[index % 4]);
  const listed = same(zip(new Array(length).fill(0x20)), 'comment of ' + length);
  assert.deepEqual(listed.entries?.map(entry => entry.name), ['a.txt'], listed.error);
  opened++;
  same(zip(decoy), 'comment of end records, ' + length);
  same(zip(decoy, 0), 'undeclared trailing end records, ' + length);
}
const whole = zip([]);
// An unlisted member ahead of the archive must be refused wherever it starts, including
// the end of an 8 KiB read, which the vector scanner leaves to its last few candidates.
const prefixed = new Uint8Array(8300 + whole.length);
prefixed.set(zip([], 0, 8300), 8300);
assert.ok(same(prefixed, 'plain prefix').entries, 'A prefix without members is allowed');
for (let at = 8160; at <= 8220; at++) {
  const bytes = prefixed.slice();
  bytes.set(whole.subarray(0, 35) /* its local header and name */, at);
  assert.match(same(bytes, 'hidden member at ' + at).error ?? '', /missing from the central directory/, 'hidden member at ' + at);
}
for (let length = 0; length < whole.length; length++) assert.ok(same(whole.slice(0, length), 'cut to ' + length).error, 'A ZIP cut to ' + length + ' bytes must not open');
console.log(`PASS vector and scalar engines agree on ${opened} comment lengths, decoy end records, hidden members at a read boundary and every truncation`);

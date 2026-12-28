import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {engineAssets, simdProbe} from '../engine/wasm-variant.ts';
import create from '../public/engine/archive-engine.js';

const validate = WebAssembly.validate;
assert.equal(validate(new Uint8Array(simdProbe)), true);
for (const simd of [true, false]) {
  const suffix = simd ? '' : '-scalar';
  let assets;
  try {
    WebAssembly.validate = bytes => {
      assert.deepEqual([...bytes], simdProbe);
      return simd;
    };
    assets = engineAssets();
    assert.equal(assets.script, '/engine/archive-engine.js');
    assert.equal(assets.locateFile('archive_engine.wasm'), '/engine/archive_engine' + suffix + '.wasm');
    const prod = engineAssets('build');
    assert.equal(prod.script, '/engine/archive-engine-build.js');
    assert.equal(prod.locateFile('archive_engine.wasm'), '/engine/archive_engine' + suffix + '-build.wasm');
    assert.equal(prod.locateFile('extra.data'), '/engine/extra.data');
  } finally {
    WebAssembly.validate = validate;
  }
  const wasmBinary = readFileSync(new URL('../public' + assets.locateFile('archive_engine.wasm'), import.meta.url));
  const m = await create({wasmBinary});
  const run = request => {
    const p = m.ccall('engine_run', 'number', ['string'], [JSON.stringify(request)]);
    try {return JSON.parse(m.UTF8ToString(p));} finally {m._engine_free(p);}
  };
  const bytes = new TextEncoder().encode('Wasm round trip');
  m.FS.mkdir('/input');
  m.FS.writeFile('/input/item.txt', bytes);
  const written = run({op:'create',format:'zip',paths:['/input/item.txt'],password:''});
  assert.equal(written.error, undefined);
  m.FS.rename('/out/archive.zip','/input/archive.zip');
  const read = run({op:'extract',format:'zip',paths:['/input/archive.zip'],password:''});
  assert.equal(read.error, undefined);
  assert.deepEqual(m.FS.readFile('/out/item.txt'), bytes);
  assert.equal(typeof m._zip_download_new, 'function');
}
console.log('PASS SIMD and scalar routing, ZIP round trips and streaming exports');

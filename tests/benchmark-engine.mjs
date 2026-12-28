// Serve the repository root over loopback. Put the reference JS and WASM in
// .cache/simd-bench/baseline/ and run this module in a dedicated Web Worker.
// Only engine_run is timed. Setup, JSON decoding and byte comparisons are excluded.
const baseline = new URL('../.cache/simd-bench/baseline/', import.meta.url);
const candidate = new URL('../public/engine/', import.meta.url);
const fixtures = new URL('fixtures/compatibility/', import.meta.url);

async function bytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw Error('Missing benchmark input ' + url.pathname);
  return new Uint8Array(await response.arrayBuffer());
}

async function load(directory) {
  const {default: create} = await import(new URL('archive-engine.js', directory));
  const engine = await create();
  const fs = engine.FS;
  fs.mkdir('/input');
  fs.mkdir('/out');
  function clear(path) {
    for (const name of fs.readdir(path)) {
      if (name === '.' || name === '..') continue;
      const child = path + '/' + name;
      if (fs.isDir(fs.stat(child).mode)) {
        clear(child);
        fs.rmdir(child);
      } else fs.unlink(child);
    }
  }
  return (request, files) => {
    clear('/input');
    clear('/out');
    const paths = Object.entries(files).map(([name, data]) => {
      const path = '/input/' + name;
      if (name.includes('/')) fs.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      fs.writeFile(path, data);
      return path;
    });
    const args = [JSON.stringify({paths, password: '', ...request})];
    const start = performance.now();
    const pointer = engine.ccall('engine_run', 'number', ['string'], args);
    const ms = performance.now() - start;
    let result;
    try { result = JSON.parse(engine.UTF8ToString(pointer)); }
    finally { engine._engine_free(pointer); }
    if (result.error) throw Error(result.error);
    if (['verify', 'repair'].includes(request.op) && !result.complete) throw Error('Incomplete recovery');
    const names = result.publishFiles ?? fs.readdir('/out').filter(name => !name.startsWith('.'));
    const output = Object.fromEntries(names.map(name => [name, fs.readFile('/out/' + name)]));
    if (request.op === 'list') {
      if (!Array.isArray(result.entries)) throw Error('Missing archive inventory');
      output['inventory.json'] = new TextEncoder().encode(JSON.stringify(result));
    }
    return {ms, output};
  };
}

function compare(label, output, expected) {
  if (Object.keys(output).length !== Object.keys(expected).length) throw Error(label + ' file count');
  for (const [name, data] of Object.entries(expected)) {
    const actual = output[name];
    if (actual?.length !== data.length) throw Error(label + ' size mismatch for ' + name);
    for (let i = 0; i < data.length; i++) {
      if (actual[i] !== data[i]) throw Error(label + ' byte mismatch for ' + name + ' at ' + i);
    }
  }
}

function median(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const mid = sorted.length / 2;
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

async function benchmark() {
  const engines = [await load(baseline), await load(candidate)];
  function measure(label, request, files, expected, repetitions = 1) {
    const samples = [[], []];
    for (let pair = 0; pair < 10; pair++) {
      for (const index of pair % 2 ? [1, 0] : [0, 1]) {
        let total = 0;
        for (let n = 0; n < repetitions; n++) {
          const {ms, output} = engines[index](request, files);
          compare(label, output, expected);
          total += ms;
        }
        if (pair >= 2) samples[index].push(total / repetitions);
      }
    }
    const [before, after] = samples.map(median);
    postMessage({label, before, after, changePct: 100 * (after / before - 1), samples});
  }

  if (new URL(import.meta.url).searchParams.has('metadata')) {
    // Build each archive once with the reference engine. Both readers must
    // produce the same inventory, including every name and metadata field.
    function list(label, format, files, repetitions = 1) {
      const create = {op: 'create', format, codec: 'copy'};
      const archive = engines[0](create, files).output;
      const request = {op: 'list', format};
      const expected = engines[0](request, archive).output;
      measure(format.toUpperCase() + ' ' + label, request, archive, expected, repetitions);
    }
    for (const format of ['zip', 'tar']) {
      for (const [label, path] of [
        ['short', i => 'file-' + i + '.log'],
        ['nested', i => 'packages/Core/Tools/src/Module_' + i + '/Build_MANIFEST.json'],
        ['Unicode', i => '資料/Résumé/🚀_' + i + '/東京.txt'],
      ]) {
        const entries = Array.from({length: 1024}, (_, i) => [path(String(i).padStart(5, '0')), new Uint8Array()]);
        list(label + ' 1024 entries', format, Object.fromEntries(entries));
      }
    }
    list('one stored MiB', 'zip', {'sample.bin': new Uint8Array(1024 * 1024)}, 64);
    return;
  }

  // The same real binary payload for every codec, even as the candidate changes.
  const source = (await bytes(new URL('archive_engine.wasm', baseline))).slice(0, 4 * 1024 * 1024);
  const files = {'sample.bin': source};
  const damaged = source.slice();
  for (let i = 0; i < 4; i++) damaged[65536 * i + 123] ^= 255;
  if (new URL(import.meta.url).searchParams.has('par3')) {
    const parity = {};
    for (const name of ['set.par3', 'set.vol0+1.par3', 'set.vol1+2.par3', 'set.vol3+4.par3', 'set.vol7+1.par3']) {
      parity[name] = await bytes(new URL('../par3/' + name, baseline));
    }
    measure('PAR3 4 MiB verify', {op: 'verify'}, {...files, ...parity}, {});
    measure('PAR3 4 MiB repair', {op: 'repair'}, {'sample.bin': damaged, ...parity}, files);
    return;
  }
  for (const [label, format, codec] of [
    ['ZIP Deflate', 'zip', 'deflate'], ['7z LZMA2', '7z', 'lzma2'],
    ['Zstandard', 'zstd'], ['Brotli', 'br'], ['LZ4', 'lz4'],
  ]) {
    const create = {op: 'create', format, codec, inputMetadata: [{name: 'sample.bin', modifiedTime: 1700000000000}]};
    const archive = engines[0](create, files).output;
    measure(label + ' create', create, files, archive);
    measure(label + ' extract', {op: 'extract', format}, archive, files);
  }
  const rar = {'rar4_ppm_solid_mv.rar': await bytes(new URL('rar4_ppm_solid_mv.rar', fixtures))};
  const extract = {op: 'extract'};
  measure('RAR4 PPM extract', extract, rar, engines[0](extract, rar).output);

  const create = {op: 'create', format: 'par2', blockSize: 65536, recoveryBlocks: 8};
  const parity = engines[0](create, files).output;
  measure('PAR2 create', create, files, parity);
  measure('PAR2 verify', {op: 'verify'}, {...files, ...parity}, {});
  measure('PAR2 repair', {op: 'repair'}, {'sample.bin': damaged, ...parity}, files);

  // Batch the small reference set to reduce the effect of browser timer precision.
  const input = await bytes(new URL('reference-input.bin', fixtures));
  const sets = await (await fetch(new URL('par3-manifest.json', fixtures))).json();
  const volumes = {};
  for (const name of sets.find(set => set.feature === 'fft16').files) {
    volumes[name] = await bytes(new URL(name, fixtures));
  }
  measure('PAR3 verify', {op: 'verify'}, {'input.bin': input, ...volumes}, {}, 32);
  const broken = input.slice();
  broken[2050] ^= 255;
  measure('PAR3 repair', {op: 'repair'}, {'input.bin': broken, ...volumes}, {'input.bin': input}, 32);
}

benchmark().then(() => postMessage({done: true})).catch(error => postMessage({error: String(error), stack: error.stack}));

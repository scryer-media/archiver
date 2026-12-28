import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expectedHooks, loaderProblems} from '../scripts/check-loader.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const loader = await readFile(join(root, 'public/engine/archive-engine.js'), 'utf8');
assert.deepEqual(loaderProblems(loader), [], 'The committed loader must be able to suspend');

// The runtime compares its number of wrapped imports with these fixed counts.
for (const [file, option] of [['engine/jspi.ts', 'wrapInput'], ['engine/jspi-output.ts', 'wrapDirectOutput']]) {
  const count = /this\.wrapped === (\d+)/.exec(await readFile(join(root, file), 'utf8'))?.[1];
  assert.equal(Number(count), expectedHooks[option].length, file + ' must expect every hook');
}
for (const name of Object.values(expectedHooks).flat()) {
  const only = loaderProblems(loader.replace(new RegExp(`^\\s*${name} = .*\\n`, 'm'), ''));
  assert.deepEqual(only.filter(problem => problem.startsWith(name + ':')).length, 1, 'unwrapped ' + name);
  assert.match(loaderProblems(loader.replace(new RegExp(`(@export \\*/ \\w+: )${name}\\b`), '$1_other')).join('\n'), new RegExp(name + ': not in the import table'));
  assert.match(loaderProblems(loader.replace(`function ${name}(`, 'function _renamed(')).join('\n'), new RegExp(name + ': not defined'));
}
assert.match(loaderProblems(loader.replace('var wasmImports', 'var other')).join(), /import table/);
assert.match(loaderProblems(loader.replace('if (Module["wrapInput"])', 'if (false)')).join(), /wrapInput: the hook section is missing/);

// build.sh itself, with stand-ins for the compilers: what it refuses, and that
// a refused build leaves the published engine alone.
const work = await mkdtemp(join(tmpdir(), 'archiver-engine-build-'));
try {
  const bin = join(work, 'bin'), published = join(work, 'public/engine');
  await mkdir(bin);
  await mkdir(join(work, 'engine'));
  await mkdir(published, {recursive: true});
  for (const file of ['build.sh', 'emscripten-version', 'direct-output.pre.js']) await cp(join(root, 'engine', file), join(work, 'engine', file));
  await cp(join(root, 'scripts'), join(work, 'scripts'), {recursive: true});
  const stub = async (name, body) => { await writeFile(join(bin, name), '#!/bin/sh\nset -eu\n' + body); await chmod(join(bin, name), 0o755); };
  await stub('rustup', 'echo rustc\n');
  await stub('emcc', 'echo "$TEST_EMCC"\n');
  await stub('cargo', 'out=target/wasm32-unknown-emscripten/release\nmkdir -p "$out"\ncp "$TEST_LOADER" "$out/archive-engine.js"\necho "new $RUSTFLAGS" > "$out/archive_engine.wasm"\n');
  await stub('wasm-opt', 'case "$*" in *"${TEST_FAIL:-none}"*) exit 9;; esac\nwhile [ $# -gt 3 ]; do shift; done\ncp "$1" "$3"\n');
  const good = join(work, 'good.js'), bad = join(work, 'bad.js');
  await writeFile(good, loader);
  await writeFile(bad, loader.replace(/^\s*_fd_pwrite = .*\n/m, ''));
  const names = ['archive-engine.js', 'archive_engine-scalar.wasm', 'archive_engine.wasm'];
  const build = async env => {
    for (const name of names) await writeFile(join(published, name), 'old');
    const result = spawnSync('sh', [join(work, 'engine/build.sh')], {encoding: 'utf8', env: {...process.env, PATH: bin + ':' + process.env.PATH, ...env}});
    const contents = await Promise.all(names.map(name => readFile(join(published, name), 'utf8')));
    assert.deepEqual((await readdir(published)).sort(), names);
    return {...result, contents};
  };
  const version = (await readFile(join(root, 'engine/emscripten-version'), 'utf8')).trim();
  const old = names.map(() => 'old');
  for (const [reason, env, message] of [
    ['another Emscripten', {TEST_EMCC: '0.0.1', TEST_LOADER: good}, /is required .*found 0\.0\.1/],
    ['a missing hook', {TEST_EMCC: version, TEST_LOADER: bad}, /_fd_pwrite: not wrapped/],
    ['a failed second variant', {TEST_EMCC: version, TEST_LOADER: good, TEST_FAIL: '--disable-simd'}, /^/],
  ]) {
    const refused = await build(env);
    assert.notEqual(refused.status, 0, reason + ' must fail the build');
    assert.match(refused.stderr, message, reason);
    assert.deepEqual(refused.contents, old, reason + ' must leave the published engine alone');
  }
  for (const emcc of [version, version + '-git']) {
    const built = await build({TEST_EMCC: emcc, TEST_LOADER: good});
    assert.equal(built.status, 0, built.stderr);
    assert.equal(built.contents[0], loader);
    assert.match(built.contents[1], /^new .*-simd128/);
    assert.match(built.contents[2], /^new .*\+simd128/);
  }
  assert.deepEqual((await readdir(join(work, 'engine/target'))).filter(name => name.startsWith('engine-staging')), []);
} finally { await rm(work, {recursive: true, force: true}); }
console.log('PASS engine loader hooks: committed loader, each hook removed, and build.sh refusals leave the published engine alone');

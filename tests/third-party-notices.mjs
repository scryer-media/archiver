import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fingerprint, noticesPath, readSources, shippedNpm} from '../scripts/third-party-notices.mjs';

const refresh = 'Run node scripts/third-party-notices.mjs';
const sources = readSources(), notices = readFileSync(noticesPath, 'utf8');
assert.equal(/^Dependencies: (\w+)$/m.exec(notices)?.[1], fingerprint(sources), 'The notices are older than the dependencies. ' + refresh);

// What the fingerprint must notice, and what it must not.
const changed = (key, from, to) => {
  assert.ok(sources[key].includes(from), key + ' has ' + from);
  return fingerprint({...sources, [key]: sources[key].replace(from, to)}) !== fingerprint(sources);
};
assert.ok(changed('cargoLock', 'version = "', 'version = "9'));
assert.ok(changed('cargoToml', '[dependencies]', '[dependencies]\nnew = "1"'));
assert.ok(changed('emscripten', '.', '.9'));
const lock = JSON.parse(sources.packageLock), edit = change => {
  const copy = structuredClone(lock);
  change(copy.packages);
  return fingerprint({...sources, packageLock: JSON.stringify(copy)}) !== fingerprint(sources);
};
assert.ok(edit(packages => { packages['node_modules/file-type'].version = '0.0.1'; }));
assert.ok(edit(packages => { packages['node_modules/new'] = {version: '1.0.0', license: 'MIT'}; }));
assert.ok(!edit(packages => { packages['node_modules/new'] = {version: '1.0.0', license: 'MIT', dev: true}; }), 'Development tools are not shipped');

// Every listed package is one the lockfiles have, and every text it refers to is there.
const rule = '='.repeat(72);
const [list, ...rest] = notices.split(`${rule}\n[1]\n${rule}\n`);
const texts = ('\n' + rest.join('')).split(new RegExp(`\\n${rule}\\n\\[\\d+\\]\\n${rule}\\n`));
assert.ok(texts.every(text => text.trim().length > 0), 'Every licence text has content');
const entries = Array.from(list.matchAll(/^(\S.*) (\S+)\n  Licence: (.+)\n(?:  Source: .+\n)?  Texts: (.+)$/gm), ([, name, version, licence, used]) => ({name, version, licence, used}));
assert.equal(entries.length, list.match(/^  Licence:/gm).length);
for (const {name, used} of entries) {
  for (const [, number] of used.matchAll(/\[(\d+)\]/g)) assert.ok(texts[number - 1], `${name} refers to missing text ${number}`);
}
assert.deepEqual(entries.filter(entry => !entry.used.startsWith('[')).map(entry => entry.name), ['blake2s_simd'], 'Packages without any licence text');

const heading = title => list.indexOf('\n' + title + '\n');
const within = (from, to) => entries.filter(({name, version}) => {
  const at = list.indexOf(`\n${name} ${version}\n`);
  return at > heading(from) && (to === undefined || at < heading(to));
});
const engine = within('Archive engine (WebAssembly)', 'Compiler runtimes in the archive engine');
const locked = new Set(Array.from(sources.cargoLock.matchAll(/^name = "(.+)"\nversion = "(.+)"$/gm), ([, name, version]) => name + ' ' + version));
for (const {name, version} of engine) assert.ok(locked.has(name + ' ' + version), `${name} ${version} is not in engine/Cargo.lock`);
const direct = sources.cargoToml.split('[dependencies]')[1].split('\n[')[0].trim().split('\n').map(line => /package = "([^"]+)"/.exec(line)?.[1] ?? line.split(' ')[0]);
for (const name of direct) assert.ok(engine.some(entry => entry.name === name), `${name} has no notice. ${refresh}`);
assert.deepEqual(within('Page (JavaScript and fonts)').map(entry => entry.name + ' ' + entry.version), shippedNpm(lock).map(entry => entry.name + ' ' + entry.version));
for (const name of ['Emscripten', 'musl (from Emscripten)', 'Rust standard library']) assert.ok(entries.some(entry => entry.name === name), name);
assert.doesNotMatch(notices, /\/(?:Users|home)\/\w+\//, 'No local paths');
console.log(`PASS third-party notices: ${engine.length} crates, ${entries.length - engine.length} runtimes and page packages, ${texts.length} licence texts, current with both lockfiles`);

// Writes public/third-party-notices.txt: what the shipped Wasm engine and page
// contain that others wrote, under which licence, with each licence text.
// Run it after a dependency or toolchain change: node scripts/third-party-notices.mjs
// It reads the local Cargo registry, node_modules, Emscripten and the Rust
// toolchain, and fetches nothing. A source it cannot find is an error, never a gap.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const noticesPath = join(root, 'public/third-party-notices.txt');
const target = 'wasm32-unknown-emscripten';
const licenceFile = /^(licen[sc]e|copying|notice|unlicense|copyright|authors)/i;
const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0;

/** The npm packages the page bundles: everything in the lockfile that is not only for development. */
export function shippedNpm(lock) {
  return Object.entries(lock.packages)
    .filter(([path, entry]) => path && !entry.dev && !entry.devOptional)
    .map(([path, entry]) => ({path, name: path.slice(path.lastIndexOf('node_modules/') + 13), version: entry.version, licence: entry.license}))
    .sort(byName);
}
/** Changes whenever the shipped dependencies can have changed. */
export function fingerprint({cargoLock, cargoToml, packageLock, emscripten}) {
  const hash = createHash('sha256');
  for (const part of [cargoLock, cargoToml, JSON.stringify(shippedNpm(JSON.parse(packageLock))), emscripten.trim()]) hash.update(part).update('\0');
  return hash.digest('hex');
}
export function readSources(read = path => readFileSync(join(root, path), 'utf8')) {
  return {cargoLock: read('engine/Cargo.lock'), cargoToml: read('engine/Cargo.toml'), packageLock: read('package-lock.json'), emscripten: read('engine/emscripten-version')};
}

const run = (command, args) => execFileSync(command, args, {cwd: join(root, 'engine'), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});
const textsIn = directory => readdirSync(directory, {withFileTypes: true})
  .filter(entry => entry.isFile() && licenceFile.test(entry.name))
  .map(entry => entry.name).sort()
  .map(name => ({name, text: readFileSync(join(directory, name), 'utf8')}));

/** Crates linked into the engine. Build scripts, tests and procedural macros run only while it is built. */
function crates() {
  const metadata = JSON.parse(run('cargo', ['metadata', '--locked', '--offline', '--format-version', '1', '--filter-platform', target, '--features', 'par3-rs/wasm-simd']));
  const packages = new Map(metadata.packages.map(item => [item.id, item])), nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const macro = item => item.targets.some(entry => entry.kind.includes('proc-macro'));
  const found = new Set(), pending = [metadata.resolve.root];
  while (pending.length) {
    for (const dependency of nodes.get(pending.pop()).deps) {
      if (found.has(dependency.pkg) || !dependency.dep_kinds.some(kind => kind.kind === null) || macro(packages.get(dependency.pkg))) continue;
      found.add(dependency.pkg);
      pending.push(dependency.pkg);
    }
  }
  return Array.from(found, id => packages.get(id)).sort(byName).map(item => {
    const directory = dirname(item.manifest_path), texts = textsIn(directory);
    if (item.license_file && !texts.some(text => text.name === item.license_file)) texts.push({name: item.license_file, text: readFileSync(join(directory, item.license_file), 'utf8')});
    return {name: item.name, version: item.version, licence: item.license ?? 'see the licence text', source: item.repository, texts};
  });
}
function npmPackages(packageLock) {
  return shippedNpm(JSON.parse(packageLock)).map(({path, ...item}) => {
    const directory = join(root, path), installed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    if (installed.version !== item.version) throw new Error(`${item.name}: ${installed.version} is installed but the lockfile has ${item.version}; run npm ci`);
    const repository = typeof installed.repository === 'string' ? installed.repository : installed.repository?.url;
    return {...item, source: repository, texts: textsIn(directory)};
  });
}
const plain = html => html.replace(/^[\s\S]*?<body>/, '').replace(/<[^>]+>/g, '')
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
/** Runtime code the two compilers add to every build. */
function runtimes(emscripten) {
  const version = run('emcc', ['-dumpversion']).trim().replace(/-git$/, '');
  if (version !== emscripten.trim()) throw new Error(`Emscripten ${emscripten.trim()} is required; found ${version}`);
  const compiler = run('em-config', ['EMSCRIPTEN_ROOT']).trim(), system = join(compiler, 'system/lib');
  const own = [join(compiler, 'LICENSE'), join(compiler, '../LICENSE')].find(existsSync);
  if (!own) throw new Error('The Emscripten licence was not found');
  const library = (name, licence, path) => ({name, version, licence, texts: [{name: 'licence', text: readFileSync(path, 'utf8')}]});
  const rust = join(run('rustc', ['--print', 'sysroot']).trim(), 'share/doc/rust');
  return [
    library('Emscripten', 'MIT OR NCSA', own),
    library('musl (from Emscripten)', 'MIT', join(system, 'libc/musl/COPYRIGHT')),
    ...['compiler-rt', 'libcxx', 'libcxxabi', 'libunwind'].map(name => library(name + ' (from Emscripten)', 'Apache-2.0 WITH LLVM-exception', join(system, name, 'LICENSE.TXT'))),
    {
      name: 'Rust standard library', version: run('rustc', ['--version']).split(' ')[1], licence: 'MIT OR Apache-2.0', source: 'https://github.com/rust-lang/rust',
      texts: [{name: 'copyright', text: plain(readFileSync(join(rust, 'COPYRIGHT-library.html'), 'utf8'))}, ...['MIT.txt', 'Apache-2.0.txt'].map(name => ({name, text: readFileSync(join(rust, 'licenses', name), 'utf8')}))],
    },
  ];
}

export function generate() {
  const sources = readSources(), numbers = new Map(), texts = [];
  const clean = text => text.replace(/\r\n?/g, '\n').replace(/[ \t\f]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  // Many packages carry the same licence text; each distinct one is printed once.
  const number = text => {
    const key = clean(text).replace(/\s+/g, ' ');
    if (!numbers.has(key)) { texts.push(clean(text)); numbers.set(key, texts.length); }
    return numbers.get(key);
  };
  const section = (title, items) => [title, '-'.repeat(title.length), ...items.map(item => {
    const used = [...new Set(item.texts.filter(text => clean(text.text)).map(text => number(text.text)))];
    const link = item.source?.replace(/^git\+/, '').replace(/\.git$/, '');
    return `${item.name} ${item.version}\n  Licence: ${item.licence}\n${link ? `  Source: ${link}\n` : ''}  ${used.length ? 'Texts: ' + used.map(value => `[${value}]`).join(' ') : 'Texts: none shipped with the package'}`;
  }), ''];
  const body = [
    ...section('Archive engine (WebAssembly)', crates()),
    ...section('Compiler runtimes in the archive engine', runtimes(sources.emscripten)),
    ...section('Page (JavaScript and fonts)', npmPackages(sources.packageLock)),
  ];
  const rule = '='.repeat(72);
  return ['Third-party notices for Archiver', '', 'Archiver includes the software listed here. Numbers in brackets refer to the licence texts that follow.',
    'Generated by scripts/third-party-notices.mjs.', 'Dependencies: ' + fingerprint(sources), '', ...body,
    ...texts.flatMap((text, index) => [rule, `[${index + 1}]`, rule, text, ''])].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const notices = generate();
  writeFileSync(noticesPath, notices);
  console.log(`${noticesPath}: ${Buffer.byteLength(notices)} bytes`);
}

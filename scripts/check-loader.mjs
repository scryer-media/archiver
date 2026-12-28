// The engine suspends on file reads and folder writes only when every hook in
// engine/direct-output.pre.js really wraps an import of the generated loader.
// Emscripten chooses the names, so a new version can drop one without an error.
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const readHooks = ['_fd_read', '_fd_pread'];
const outputHooks = [
  '_fd_write', '_fd_pwrite', '_fd_close',
  '___syscall_openat', '___syscall_mkdirat', '___syscall_ftruncate64', '___syscall_unlinkat',
];
export const expectedHooks = {wrapInput: readHooks, wrapDirectOutput: outputHooks};

/** Every reason the loader cannot suspend as intended; empty when it can. */
export function loaderProblems(source) {
  const problems = [];
  const table = source.search(/^\s*(?:var|const|let) wasmImports\s*=\s*\{/m);
  if (table < 0) return ['the import table (wasmImports) was not found'];
  const end = source.indexOf('\n};', table);
  const imports = source.slice(table, end < 0 ? undefined : end);
  for (const [option, names] of Object.entries(expectedHooks)) {
    const start = source.search(new RegExp(`^if \\(Module\\[["']${option}["']\\]\\) \\{`, 'm'));
    if (start < 0) { problems.push(`${option}: the hook section is missing`); continue; }
    if (start > table) problems.push(`${option}: the hook section runs after the import table is built`);
    const section = source.slice(start, source.indexOf('\n}', start));
    const hooked = Array.from(section.matchAll(/^\s*(\w+) = \w+\(\1, /gm), match => match[1]);
    for (const name of names) {
      if (!hooked.includes(name)) problems.push(`${name}: not wrapped by ${option}`);
      if (!new RegExp(`^\\s*(?:async )?function ${name}\\(`, 'm').test(source)) problems.push(`${name}: not defined as a function`);
      if (!new RegExp(`\\b${name}\\s*(?:,|\\n|$)`).test(imports)) problems.push(`${name}: not in the import table`);
    }
    for (const name of hooked) if (!names.includes(name)) problems.push(`${name}: wrapped by ${option} but not expected`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2];
  if (!path) throw new Error('usage: check-loader.mjs path/to/archive-engine.js');
  const problems = loaderProblems(readFileSync(path, 'utf8'));
  if (problems.length) {
    console.error(`${path} cannot be used:\n` + problems.map(problem => '  ' + problem).join('\n'));
    process.exitCode = 1;
  }
}

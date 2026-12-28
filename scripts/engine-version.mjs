import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
export const engineFiles = ['archive-engine.js', 'archive_engine.wasm', 'archive_engine-scalar.wasm'];
export function engineVersion(directory) {
  const hash = createHash('sha256');
  for (const name of engineFiles) hash.update(readFileSync(resolve(directory, name)));
  return hash.digest('hex').slice(0, 20);
}

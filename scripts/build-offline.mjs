import { readdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { engineFiles, engineVersion } from './engine-version.mjs';
import { offlineWorkerSource } from './offline-worker.mjs';
const outputDirectory=process.argv[2]||'dist';
if(!/^dist(?:-[a-z0-9-]+)?$/.test(outputDirectory))throw new Error('Expected a local dist output directory');
const nativeVersion = engineVersion(outputDirectory+'/engine');
for (const name of engineFiles) {
 const versioned = name.replace(/\.(js|wasm)$/, `-${nativeVersion}.$1`);
 await rename(outputDirectory+'/engine/'+name, outputDirectory+'/engine/'+versioned);
}
const paths=[];
async function walk(dir){for(const entry of await readdir(dir,{withFileTypes:true})){const path=`${dir}/${entry.name}`;if(entry.isDirectory())await walk(path);else if(!['sw.js','_headers'].includes(entry.name))paths.push('/'+path.slice(outputDirectory.length+1));}}
await walk(outputDirectory);
paths.sort();
// Worker logic is part of the cache identity, so a logic-only update cannot
// populate or delete the cache still used by the active worker.
const version=createHash('sha256');
version.update(await readFile(new URL(import.meta.url)));
version.update(await readFile(new URL('./offline-worker.mjs',import.meta.url)));
// Hosting configuration is not served by Pages, but policy-only updates need a new cohort.
version.update(await readFile(outputDirectory+'/_headers'));
const assets=[];
for(const path of paths){const bytes=await readFile(outputDirectory+path);version.update(path);version.update(bytes);assets.push({path,sha256:createHash('sha256').update(bytes).digest('hex')});}
const index=assets.find(asset=>asset.path==='/index.html');if(!index)throw new Error('Offline application HTML is missing');
const cache='scryer-archive-'+version.digest('hex').slice(0,12);
await writeFile(outputDirectory+'/sw.js',offlineWorkerSource(cache,[{path:'/',sha256:index.sha256},...assets]));

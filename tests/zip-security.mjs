import {runWorker as worker} from './lib/zip-worker-harness.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const [providedRoot,reportPath]=process.argv.slice(2);
const fixtureRoot=providedRoot||await mkdtemp(join(tmpdir(),'archive-zip-security-'));
try {
if(!providedRoot){
 const builder=fileURLToPath(new URL('./build-zip-security-fixtures.py',import.meta.url));
 execFileSync('python3',[builder,'--output',fixtureRoot],{stdio:['ignore','ignore','inherit']});
}
const manifest=JSON.parse(await readFile(join(fixtureRoot,'manifest.json'),'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const report={scope:'Rust WebAssembly ZIP engine with monitored output',cases:[]};
for(const spec of manifest.cases){const item={id:spec.id,status:'FAIL'};report.cases.push(item);try{
 const bytes=await readFile(join(fixtureRoot,spec.archive));assert.equal(bytes.length,spec.bytes);assert.equal(hash(bytes),spec.sha256);const file=new File([bytes],spec.archive);
 const listed=await worker(file,'list');item.listRejected=!!listed.result.error;
 const extracted=await worker(file,'extract');item.outputBytes=extracted.bytes;item.closed=extracted.closed;item.aborted=extracted.aborted;
 if(spec.expectation==='accept'){assert.equal(listed.result.error,undefined);assert.equal(extracted.result.error,undefined);assert.equal(extracted.closed,true);const output=new Uint8Array(await new Blob(extracted.chunks).arrayBuffer());assert.equal(output.length,manifest.payload.bytes);assert.equal(hash(output),manifest.payload.sha256);item.allPayloadBytesAndHash=true;}
 else{assert.ok(extracted.result.error,'Unsafe/corrupt fixture was accepted');assert.match(extracted.result.error,/unsafe filename|ambiguous|archive|zip|path|link|special|duplicate|invalid|size|signature|CRC|checksum|overlap|directory|entry|format|metadata|precision/i);assert.doesNotMatch(extracted.result.error,/worker failed|cannot read|not a function|fetch failed|module|ReferenceError|Unsupported TAR or GZIP/i);item.rejection=extracted.result.error;if(spec.id!=='body-corruption'){assert.equal(listed.result.error!==undefined,true,'Metadata preflight did not reject fixture');assert.equal(extracted.bytes,0,'Rejected header/path fixture wrote output');assert.equal(extracted.closed,false);}}
 item.status='PASS';}catch(error){item.error=String(error);}if(reportPath){await mkdir(dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));}}
report.pass=report.cases.filter(item=>item.status==='PASS').length;report.fail=report.cases.length-report.pass;console.log(JSON.stringify(report,null,2));if(report.fail)process.exitCode=1;
}finally{
 if(!providedRoot)await rm(fixtureRoot,{recursive:true,force:true});
}

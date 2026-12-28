import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {webcrypto} from 'node:crypto';
import ts from '@typescript/typescript6';
import {Worker,MessageChannel} from 'node:worker_threads';
import * as destination from '../../engine/destination.ts';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const sourceCache=new Map();
const workerSources=new Map();
async function compileWorker(path){
 if(workerSources.has(path))return;
 const source=(await readFile(path,'utf8')).replaceAll('import.meta.env.PROD','false').replaceAll('import.meta.env.VITE_NATIVE_ENGINE_VERSION','undefined');
 const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 workerSources.set(path,compiled);
 for(const {fileName} of ts.preProcessFile(compiled).importedFiles){
  if(fileName.startsWith('.'))await compileWorker(resolve(dirname(path),fileName+(fileName.endsWith('.ts')?'':'.ts')));
 }
}
async function source(path){if(!sourceCache.has(path))sourceCache.set(path,ts.transpileModule((await readFile(path,'utf8')).replaceAll('import.meta.url',JSON.stringify('https://local.test/worker.js')),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText);return sourceCache.get(path);}
export async function runWorker(file,op,options={}){
 if(!options.nativeStreams)return runZipWorker(file,op,options);
 const sources=new Map();async function gather(path){if(sources.has(path))return;const compiled=await source(path);sources.set(path,compiled);for(const match of compiled.matchAll(/require\(["']([^"']+)["']\)/g)){if(match[1].startsWith('.'))await gather(resolve(dirname(path),match[1]+(match[1].endsWith('.ts')?'':'.ts')));}}await gather(resolve(root,'src/fallback.worker.ts'));
 const messages=[],chunks=[];let closed=false,aborted=false;const self={postMessage:message=>messages.push(message)};
 const sink=new WritableStream({write(chunk){chunks.push(chunk.slice())},close(){closed=true},abort(){aborted=true}});
 const context=vm.createContext({...(options.nativeStreams?{CompressionStream,DecompressionStream}:{}),File,Blob,WritableStream,ReadableStream,TransformStream,Uint8Array,Uint16Array,Uint32Array,DataView,TextEncoder,TextDecoder,Map,Set,Promise,Error,TypeError,RangeError,Number,BigInt,Math,JSON,Array,Object,DOMException,crypto:webcrypto,performance,console,setTimeout,clearTimeout,navigator:{storage:{getDirectory:async()=>{throw Error('No OPFS in Node worker regression')}}},self});
 const modules=new Map();function load(path){if(modules.has(path))return modules.get(path).exports;const module={exports:{}};modules.set(path,module);const require=name=>name.startsWith('.')?load(resolve(dirname(path),name+(name.endsWith('.ts')?'':'.ts'))):(()=>{throw Error('Unexpected worker dependency: '+name)})();vm.runInContext('(function(exports,require,module){'+sources.get(path)+'\n})',context,{filename:path})(module.exports,require,module);return module.exports;}
 load(resolve(root,'src/fallback.worker.ts'));await self.onmessage({data:{op,files:[file],storageId:'security-fixture',...options,...(op==='extract'&&options.captureDownload!==false?{downloadStream:sink}:{})}});
 const result=messages.findLast(message=>message.error||message.files||message.entries);assert.ok(result,'Worker returned no result: '+JSON.stringify(messages.slice(-2)));return{result,chunks,closed,aborted,bytes:chunks.reduce((n,chunk)=>n+chunk.byteLength,0)};
}

export async function loadDirectorySink(){
 const code=await source(resolve(root,'engine/directory-sink.ts'));
 const exports={};
 vm.runInNewContext(code,{exports,require(name){
  assert.equal(name,'./destination');
  return destination;
 },performance,setTimeout,clearTimeout});
 return exports;
}

async function runZipWorker(file,op,options){
 const inputs=await Promise.all((options.files??[file]).map(async f=>({
  name:f.name,mtime:f.lastModified,bytes:new Uint8Array(await f.arrayBuffer())
 })));
 const direct=op==='extract'&&(options.captureDownload!==false||options.outputDirectory);
 const chunks=[];let closed=false,aborted=false;
 const sink=options.sink??new WritableStream({write(bytes){chunks.push(bytes.slice());},close(){closed=true;},abort(){aborted=true;}});
 let bridge,port,sinkWriter;
 if(direct){
  const pair=new MessageChannel();
  port=pair.port1;
  const shared=new SharedArrayBuffer(16+1024*1024);
  bridge={shared,port:pair.port2};
  const self={postMessage(){}};
  const compiled=await source(resolve(root,'engine/direct-output.worker.ts'));
  const directorySink=await loadDirectorySink();
  vm.runInNewContext(compiled,{exports:{},self,require(name){
   if(name==='./directory-sink')return directorySink;
   if(name==='./destination')return destination;
   if(name==='./zip-stream')return {ZipStream:options.zipStream};
   throw Error(name);
  },setInterval,clearInterval,setTimeout,clearTimeout,Int32Array,Uint8Array,SharedArrayBuffer,Atomics,TextEncoder,performance});
  await self.onmessage({data:{init:true,zip:!!options.zipStream,directory:options.outputDirectory,download:options.outputDirectory?undefined:{getWriter(){return sinkWriter=sink.getWriter();}},commandPort:port,shared}});
 }
 const request={op,names:options.names,password:options.password,options:{
  format:options.format??'zip',zipDownload:!!options.zipStream,...options.creation,...options.extraction,directories:options.directories,
  outputLimitBytes:options.outputLimitBytes,downloadBridge:bridge
 }};
 await compileWorker(resolve(root,'engine/worker.ts'));
 const worker=new Worker(new URL('./wasm-zip-worker.mjs',import.meta.url),{
  workerData:{inputs,request,workerSources,virtualInput:options.virtualInput,testDirectory:options.testDirectory},transferList:bridge?[bridge.port]:[]
 });
 try{
  const result=await new Promise((resolve,reject)=>{
   worker.on('message',m=>{if(!m.progress)resolve(m);});
   worker.once('error',reject);
   worker.once('exit',code=>reject(Error('Engine worker exited: '+code)));
  });
  if(result.error&&direct&&!options.outputDirectory){
   // The download owner aborts publication when the engine rejects the archive.
   await sinkWriter.abort(result.error).catch(()=>{});
  }
  return {result,chunks,closed,aborted,bytes:chunks.reduce((n,part)=>n+part.length,0)};
 }finally{port?.close();await worker.terminate();}
}

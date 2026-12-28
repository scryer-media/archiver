// Run the application worker in a Node thread. Supply the browser's synchronous
// File reads and resolve the Vite worker modules against this checkout.
import {registerHooks} from 'node:module';
import {fileURLToPath} from 'node:url';
import {parentPort,workerData} from 'node:worker_threads';

const runtime=new URL('../../public/engine/archive-engine.js',import.meta.url);
registerHooks({
 resolve(specifier,context,next){
  if(specifier==='http://archiver.test/engine/archive-engine.js')return {url:'archiver:runtime',shortCircuit:true};
  if(context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && !specifier.endsWith('.ts'))specifier+='.ts';
  return next(specifier,context);
 },
 load(url,context,next){
  if(url==='archiver:runtime'){
   const wasm=new URL('archive_engine.wasm',runtime);
   const source=`import create from ${JSON.stringify(runtime.href)};export default options=>create({...options,locateFile:()=>${JSON.stringify(fileURLToPath(wasm))}});`;
   return {format:'module',source,shortCircuit:true};
  }
  if(!url.endsWith('.ts'))return next(url,context);
  return {format:'module',source:workerData.workerSources.get(fileURLToPath(url)),shortCircuit:true};
 }
});
globalThis.WorkerGlobalScope=class {};
globalThis.FileReaderSync=class { readAsArrayBuffer(blob){return blob.syncBytes.slice().buffer;} };
globalThis.self={location:{origin:'http://archiver.test'},postMessage:message=>parentPort.postMessage(message)};
const files=workerData.inputs.map(({name,mtime,bytes},i)=>{
 const file=new File([bytes],name,{lastModified:mtime});
 const virtual=i===0&&workerData.virtualInput;
 if(virtual){
  Object.defineProperty(file,'size',{value:virtual.size});
  let total=0;
  file.slice=(start=0,end=file.size)=>{
   const length=end-start;
   total+=length;
   if(length>virtual.maxSlice||total>virtual.maxReadBytes)throw Error('Excessive virtual file read');
   const part=new Uint8Array(length);
   const tailStart=file.size-virtual.tail.length;
   const first=Math.max(start,tailStart);
   if(first<end)part.set(virtual.tail.subarray(first-tailStart,end-tailStart),first-start);
   return Object.assign(new Blob([part]),{syncBytes:part});
  };
  return file;
 }
 const slice=file.slice.bind(file);
 file.slice=(start=0,end=file.size)=>Object.assign(slice(start,end),{syncBytes:bytes.subarray(start,end)});
 return file;
});
if (workerData.helperPort) {
 // The folder helper runs in the test's own thread. Stand in for the Worker
 // that DirectOutput.create starts, and keep this run on its synchronous paths.
 const port=workerData.helperPort;
 self.crossOriginIsolated=true;
 globalThis.Worker=class {
  constructor(){port.on('message',data=>this.onmessage?.({data}));}
  postMessage({directory:_directory,progress:_progress,...message}){port.postMessage(message);}
  terminate(){port.close();}
 };
 Object.assign(workerData.request.options,{outputDirectory:{},suspending:false});
} else if (workerData.testDirectory) {
 const {directory,stats}=await import('./test-directory.mjs').then(m=>m.createTestDirectory(workerData.testDirectory));
 workerData.request.options.outputDirectory=directory;
 self.postMessage=message=>parentPort.postMessage(message.progress?message:{...message,stats});
}
await import('../../engine/worker.ts');
await self.onmessage({data:{...workerData.request,files}});

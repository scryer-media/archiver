import {WriteBudget,ExpansionGate,outputLimit} from '../engine/output-budget';
import {browserStream,nativeStreamFormat,NativeStreamCodecError} from './native-stream';
import type {CreateOptions,ExtractionOptions} from '../engine/client';
import {destinationParent} from '../engine/destination';
import {selectEntries} from '../engine/selection';
const safe = (name: string) => {
  const path = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!path || path.startsWith('/') || /[\\\0:]/.test(path) || path.split('/').some(part => !part || part === '..' || part === '.')) throw Error('Unsafe archive path rejected: ' + name);
  return name;
};
function validateTree(entries: { name: string; isDirectory: boolean }[]): void {
  const paths = new Map<string, boolean>();
  for (const entry of entries) {
    safe(entry.name);
    const name = entry.name.replace(/\/$/, '');
    if (paths.has(name)) throw Error('Duplicate archive output path: ' + name);
    paths.set(name, entry.isDirectory);
  }
  for (const name of paths.keys()) {
    let slash = name.indexOf('/');
    while (slash !== -1) {
      if (paths.get(name.slice(0, slash)) === false) throw Error('Archive file/directory path collision: ' + name);
      slash = name.indexOf('/', slash + 1);
    }
  }
}
self.onmessage=async({data})=>{
 const {op,files,password,format,storageId,outputDirectory,downloadStream,creation,extraction,directories=[],names=files.map(file=>file.webkitRelativePath||file.name)}=data as {op:string;files:File[];password?:string;format?:string;storageId:string;creation?:CreateOptions;extraction?:ExtractionOptions;outputDirectory?:FileSystemDirectoryHandle;downloadStream?:WritableStream<Uint8Array>;directories?:string[];names?:string[]};
 let budget:WriteBudget|undefined;
 let directory:FileSystemDirectoryHandle|undefined;
 try{if(!outputDirectory&&!downloadStream)directory=await (await navigator.storage.getDirectory()).getDirectoryHandle(storageId,{create:true});}catch{}
 const memoryLimit=128*1024*1024;let sequence=0,buffered=0;
 const ensureCapacity=async(size:number)=>{if(outputDirectory||downloadStream)return;if(!directory&&size>memoryLimit)throw Error('This browser cannot stream output to local storage. The memory fallback is limited to 128 MB.');if(directory){const estimate=await navigator.storage.estimate();if(estimate.quota!==undefined&&size>estimate.quota-(estimate.usage||0))throw Error('Not enough browser storage for this operation.');}};
 let phase=op,message='Preparing archive operation',unit:'input'|'output'|undefined,totalBytes:number|undefined,totalFiles:number|undefined,processedBytes=0,outputBytes=0,filesProcessed=0,lastProgress=-Infinity;
 const emit=(force=false,commit=false)=>{
  if(!force&&performance.now()-lastProgress<250)return;lastProgress=performance.now();
  self.postMessage({progress:commit
   ? {phase:phase+'-commit',message:downloadStream?'Sending final bytes to browser download':'Committing output file',outputBytes,filesProcessed,totalFiles}
   : {phase,message,unit,processedBytes:unit?processedBytes:undefined,totalBytes:unit&&totalBytes!==undefined&&processedBytes<=totalBytes?totalBytes:undefined,outputBytes,filesProcessed,totalFiles}});
 };
 const begin=(nextPhase:string,nextMessage:string,nextUnit?:'input'|'output',total?:number,count?:number)=>{phase=nextPhase;message=nextMessage;unit=nextUnit;totalBytes=total;totalFiles=count;processedBytes=0;outputBytes=0;filesProcessed=0;emit(true);};
 const inputProgress=(bytes:number)=>{processedBytes=Math.max(processedBytes,bytes);emit();};
 const publish=(result:Record<string,unknown>)=>{if(downloadStream)result={...result,files:[],downloadSent:true,sentBytes:outputBytes};emit(true);self.postMessage({progress:{phase:'finalizing',message:downloadStream?'Sent bytes to browser download':'Preparing completed results',outputBytes,filesProcessed,totalFiles}});self.postMessage({...result,writeBudgetUsed:budget!.used});};
 let downloadUsed=false;
 const output = async (name?:string) => {
  if(downloadStream&&downloadUsed)throw Error('Download requires exactly one output file');
  if(downloadStream)downloadUsed=true;
  const target=outputDirectory&&name?await destinationParent(outputDirectory,name):undefined;
  if(target){let existing=false;try{await target.directory.getFileHandle(target.name);existing=true;}catch(error){if((error as DOMException).name!=='NotFoundError')throw error;}if(existing)throw Error('Destination already contains an output file or filesystem path alias: '+name);}
  const handle = target ? await target.directory.getFileHandle(target.name,{create:true}) : directory ? await directory.getFileHandle(String(sequence++), { create: true }) : undefined;
  const memory: Uint8Array<ArrayBuffer>[] = [];
  const sink = downloadStream || (handle ? await handle.createWritable() : new WritableStream<Uint8Array>({write(chunk){memory.push(chunk.slice());}}));
  const downstream = sink.getWriter();
  let stopped=false,pending:Uint8Array[]=[],pendingBytes=0;
  const flush=async()=>{if(!pendingBytes)return;const merged=new Uint8Array(pendingBytes);let at=0;for(const part of pending){merged.set(part,at);at+=part.byteLength;}pending=[];pendingBytes=0;await downstream.write(merged);};
  const stop=async(reason:unknown)=>{if(stopped)return;stopped=true;try{await downstream.abort(reason);}catch{}finally{try{downstream.releaseLock();}catch{}}};
  const writer = new WritableStream<Uint8Array>({
   async write(chunk) {
    try{
    budget!.charge(chunk.byteLength);
    if (!directory && !outputDirectory && !downloadStream && buffered + chunk.byteLength > memoryLimit) throw Error('Output exceeded the 128 MB memory limit.');
    // Batch small writes to browser storage.
    if(chunk.byteLength<262144){pending.push(chunk.slice());pendingBytes+=chunk.byteLength;if(pendingBytes>=1024*1024)await flush();}
    else{await flush();for(let offset=0;offset<chunk.byteLength;offset+=1024*1024)await downstream.write(chunk.subarray(offset,offset+1024*1024));}
    outputBytes+=chunk.byteLength;if(unit==='output')processedBytes+=chunk.byteLength;emit();
    if (!directory && !outputDirectory && !downloadStream) buffered += chunk.byteLength;
    }catch(error){await stop(error);throw error;}
   },
   async close(){const notice=setTimeout(()=>emit(true,true),250);try{await flush();await downstream.close();stopped=true;downstream.releaseLock();if(unit==='output')filesProcessed++;}catch(error){await stop(error);throw error;}finally{clearTimeout(notice);}emit();},
   abort: stop,
  });
  return { writer, finish: () => downloadStream ? new Blob() : handle ? handle.getFile() : new Blob(memory) };
 };
 try{
 const limit=outputLimit(data.outputLimitBytes??creation?.outputLimitBytes??extraction?.outputLimitBytes),grant=data.writeBudgetGrant??limit;
 if(!Number.isSafeInteger(grant)||grant<0)throw Error('Invalid worker write-budget grant');
 budget=new WriteBudget(Math.min(limit,grant),true);if(data.expansion)budget.gate=new ExpansionGate(data.expansion);
 const progress=(nextMessage:string,_percent?:number)=>{message=nextMessage;emit();};
 progress(directory?'Streaming with local disk storage…':'Using bounded memory storage…');
 const transform=async(file:Blob,compress:boolean,streamFormat='gz',name?:string)=>{begin(compress?'compress-read':'decompress-read',compress?'Compressing':'Decompressing','input',file.size,1);const estimate=directory?await navigator.storage.estimate():undefined;const maximum=Math.min(budget!.remaining,outputDirectory||downloadStream?budget!.limit:directory?Math.max(0,(estimate?.quota??Number.MAX_SAFE_INTEGER)-(estimate?.usage||0)):memoryLimit);const target=await output(name);let bytes=0;const guard=new TransformStream<Uint8Array,Uint8Array>({transform(chunk,controller){bytes+=chunk.length;if(!Number.isSafeInteger(bytes))throw Error('Stream output exceeds safe byte range');if(bytes>maximum){if(maximum===budget!.remaining)throw budget!.exceeded();throw Error('Stream output exceeds available storage or memory');}if(!directory&&!outputDirectory&&!downloadStream&&bytes>memoryLimit)throw Error('Expanded output exceeded the 128 MB memory limit.');controller.enqueue(chunk);}});await browserStream(file,streamFormat,compress?'compress':'decompress',inputProgress).pipeThrough(guard).pipeTo(target.writer);filesProcessed=1;emit(true,true);return target.finish();};

 if(op==='create'){
  validateTree([...names.map(name => ({name,isDirectory:false})),...directories.map(name => ({name,isDirectory:true}))]);
  if (!files.length && !directories.length) throw Error('Choose at least one file or directory');
  const inputSize=files.reduce((a,f)=>a+f.size,0);begin('create-read','Reading selected files','input',inputSize,files.length);await ensureCapacity(inputSize+(files.length+directories.length)*1024+1024);
  if(format==='gz'||nativeStreamFormat(format||'','compress')){if(directories.length)throw Error('GZIP cannot contain directories');if(files.length!==1)throw Error('GZIP takes one file. Choose TAR.GZ to package multiple files.');if(password)throw Error('GZIP does not support archive passwords.');publish({files:[{name:files[0].name+'.'+format,blob:await transform(files[0],true,format)}]});return;}
  throw Error('Unsupported browser stream format');
 }
 if(format&&nativeStreamFormat(format,'decompress')){if(files.length!==1)throw Error('Standalone streams require one input file');const name=safe(files[0].name.replace(/\.[^.]+$/,''))||'decoded.bin';selectEntries([{name,isDirectory:false,isLink:false}],extraction?.only);const blob=await transform(files[0],false,format,name);publish({files:outputDirectory?[]:[{name,blob}],savedFiles:outputDirectory?1:undefined});return;}
 throw Error('Unsupported browser stream operation');
 }catch(error){self.postMessage({writeBudgetUsed:budget?.used??0,outputLimited:!budget?.gate?.stopped&&!!budget?.failure,expansionStopped:!!budget?.gate?.stopped,error:error instanceof Error?(error.message||error.name||'Archive operation failed'):(String(error)||'Archive operation failed'),nativeCodecError:error instanceof NativeStreamCodecError});}
};

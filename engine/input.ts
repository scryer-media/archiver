export interface InputReadMetrics {
  readCalls:number; backingReads:number; backingBytes:number; cacheHitBytes:number; peakCacheBytes:number;
  asyncReads:number; reusedBuffers:number; asyncFallback:boolean;
  /** Why the stream reads were given up for this job, when they were. */
  asyncFailure?:string;
}
const READ_WINDOW = 4 * 1024 * 1024;
// A stream that neither delivers nor fails (a sleeping disk, a stalled network
// share) is given up for the synchronous read, which waits as long as it takes.
const STALL_LIMIT = 30_000;
type InputWindow = {node:any; start:number; bytes:Uint8Array; fresh:boolean};

// A BYOB read transfers the backing buffer. Only the returned view is usable,
// and implementations that ignore "min" may return several partial views.
async function fill(chunk:Blob, buffer:ArrayBuffer, stallLimit:number) {
  const reader = chunk.stream().getReader({mode:'byob'});
  let complete = false;
  try {
    let filled = 0;
    while (filled < chunk.size) {
      const remaining = chunk.size - filled;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const {value} = await Promise.race([
        reader.read(new Uint8Array(buffer, filled, remaining), {min:remaining}),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('Archive input stream stalled')), stallLimit); }),
      ]).finally(() => clearTimeout(timer));
      if (!value?.byteLength) throw Error('Incomplete archive input stream');
      buffer = value.buffer;
      filled += value.byteLength;
    }
    complete = true;
    return new Uint8Array(buffer, 0, filled);
  } finally {
    // An unfinished stream keeps reading the file until it is cancelled.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Immutable snapshots share a two-window LRU across all mounted input files.
// Only evicted buffers can be transferred to a stream reader.
export function cachedInputReads(workerfs:any, stallLimit = STALL_LIMIT) {
  const windowStart = (position:number) => Math.floor(position / READ_WINDOW) * READ_WINDOW;
  const metrics:InputReadMetrics = {readCalls:0, backingReads:0, backingBytes:0, cacheHitBytes:0,
    peakCacheBytes:0, asyncReads:0, reusedBuffers:0, asyncFallback:false};
  const windows:InputWindow[] = [];
  function lookup(node:any, start:number) {
    const index = windows.findIndex(w => w.node === node && w.start === start);
    if (index < 0) return;
    const [hit] = windows.splice(index, 1);
    windows.push(hit);
    return hit;
  }
  function add(node:any, start:number, bytes:Uint8Array) {
    if (bytes.byteLength !== Math.min(READ_WINDOW, node.size - start))
      throw Error('Archive input changed or returned an incomplete read');
    const entry = {node, start, bytes, fresh:true};
    windows.push(entry);
    metrics.backingReads++;
    metrics.backingBytes += bytes.byteLength;
    const allocated = windows.reduce((sum, w) => sum + w.bytes.buffer.byteLength, 0);
    metrics.peakCacheBytes = Math.max(metrics.peakCacheBytes, allocated);
    return entry;
  }
  async function load(node:any, start:number) {
    const old = windows.length === 2 ? windows.shift()!.bytes.buffer : undefined;
    const reuse = old instanceof ArrayBuffer && old.byteLength === READ_WINDOW;
    const chunk = node.contents.slice(start, Math.min(node.size, start + READ_WINDOW));
    const bytes = await fill(chunk, reuse ? old : new ArrayBuffer(READ_WINDOW), stallLimit);
    add(node, start, bytes);
    metrics.asyncReads++;
    if (reuse) metrics.reusedBuffers++;
  }
  function prepare(node:any, position:number) {
    if (metrics.asyncFallback || position >= node.size) return;
    const start = windowStart(position);
    if (lookup(node, start)) return;
    return load(node, start).catch(error => {
      // Retry this window through WORKERFS. Real file errors reach its EIO handler.
      metrics.asyncFallback = true;
      metrics.asyncFailure = error instanceof Error ? error.message : String(error);
    });
  }
  function read(stream:any, buffer:Uint8Array, offset:number, length:number, position:number) {
    metrics.readCalls++;
    const {node} = stream, size = node.size;
    if (![offset,length,position,size].every(value => Number.isSafeInteger(value) && value >= 0) ||
        !Number.isSafeInteger(offset + length) || offset + length > buffer.byteLength)
      throw Error('Invalid archive input read range');
    if (position >= size || length === 0) return 0;
    const count = Math.min(length, size - position);
    let copied = 0;
    while (copied < count) {
      const at = position + copied, start = windowStart(at);
      let entry = lookup(node, start);
      if (!entry) {
        if (windows.length === 2) windows.shift();
        const chunk = node.contents.slice(start, Math.min(size, start + READ_WINDOW));
        entry = add(node, start, new Uint8Array(workerfs.reader.readAsArrayBuffer(chunk)));
      }
      const within = at - start, amount = Math.min(count - copied, entry.bytes.byteLength - within);
      buffer.set(entry.bytes.subarray(within, within + amount), offset + copied);
      if (!entry.fresh) metrics.cacheHitBytes += amount;
      entry.fresh = false;
      copied += amount;
    }
    return count;
  }
  return {metrics, read, prepare, width:READ_WINDOW};
}
/** Why an input read failed, for people. A file removed after it was chosen reports NotFoundError. */
export function inputReadFailure(name:string,error:unknown):string{
  if(error instanceof Error&&error.name==='NotFoundError')return `Could not read ${name}: it was moved or deleted after it was chosen`;
  return `Could not read ${name}: ${error instanceof Error?error.message:String(error)}`;
}
// Mount inputs lazily without WORKERFS's prototype-bearing parent cache.
// A failed read reaches the engine as EIO: Emscripten turns only FS.ErrnoError
// into an error code, and any other exception aborts the WebAssembly instance.
export function mountInputs(module:any,files:File[],names:string[],onFailure?:(message:string)=>void, input?: import('./jspi').JspiInput):InputReadMetrics {
  const fs=module.FS,workerfs=module.WORKERFS;
  fs.mkdir('/input');fs.mount(workerfs,{},'/input');
  const cached=cachedInputReads(workerfs);
  const reads={metrics:cached.metrics,read(stream:any,buffer:Uint8Array,offset:number,length:number,position:number){
    try{return cached.read(stream,buffer,offset,length,position);}
    catch(error){if(error instanceof fs.ErrnoError)throw error;onFailure?.(inputReadFailure(stream.node.name,error));throw new fs.ErrnoError(29);}
  }};
  input?.connect(module, reads.read, cached);
  const root=fs.lookupPath('/input').node;
  root.contents=Object.create(null);
  const directoryMode=root.mode,fileMode=(directoryMode&0o7777)|0o100000;
  for(let index=0;index<files.length;index++){
    const parts=names[index].split('/'),name=parts.pop()!;let parent=root;
    for(const part of parts){
      let child=parent.contents[part];
      if(!child){child=workerfs.createNode(parent,part,directoryMode,0);child.contents=Object.create(null);}
      if(!fs.isDir(child.mode))throw new Error('Input file/directory path collision: '+names[index]);
      parent=child;
    }
    if(parent.contents[name])throw new Error('Input file/directory path collision: '+names[index]);
    const node=workerfs.createNode(parent,name,fileMode,0,files[index],new Date(files[index].lastModified));
    node.stream_ops={...node.stream_ops,read:reads.read};
  }
  return reads.metrics;
}
export function protectMemoryDirectories(module:any,node:any):void {
  if(!module.FS.isDir(node.mode))return;
  node.contents=Object.assign(Object.create(null),node.contents);
  const base=node.node_ops;
  node.node_ops={...base,mknod:(parent:any,name:string,mode:number,dev:number)=>{
    const child=base.mknod(parent,name,mode,dev);protectMemoryDirectories(module,child);return child;
  }};
}

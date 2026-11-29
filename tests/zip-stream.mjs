import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,statSync} from 'node:fs';
import {tmpdir,platform} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {ZipStream} from '../engine/zip-stream.ts';
import createModule from '../public/engine/archive-engine.js';
import {runWorker} from './lib/zip-worker-harness.mjs';
import {ZipReader,Uint8ArrayReader,TextWriter} from '@zip.js/zip.js';

const wasmBinary=readFileSync(new URL('../public/engine/archive_engine.wasm',import.meta.url));
const load=()=>createModule({wasmBinary,print(){},printErr(){}});
const now=Date.UTC(2024,5,1,12,0,0);
const pack=async build=>{const chunks=[];const zip=await ZipStream.create(async bytes=>{chunks.push(bytes);},now,load);await build(zip);await zip.finish();return Buffer.concat(chunks);};

{
 const mtime=Date.UTC(2006,7,11,12);
 const file=new File(['from TAR'],'note.txt',{lastModified:mtime});
 const packed=await runWorker(file,'create',{format:'tar'});
 assert.equal(packed.result.error,undefined);
 const tar=new File([packed.result.files[0].blob],'archive.tar');
 const downloaded=await runWorker(tar,'extract',{format:'tar',zipStream:{create:sink=>ZipStream.create(sink,now,load)}});
 assert.equal(downloaded.result.error,undefined);
 const reader=new ZipReader(new Uint8ArrayReader(Buffer.concat(downloaded.chunks)),{useWebWorkers:false});
 try{
  const [entry]=await reader.getEntries();
  assert.equal(entry.lastModDate.getTime(),mtime);
  assert.equal(await entry.getData(new TextWriter()),'from TAR');
 }finally{await reader.close();}
}

{
 const dates=await pack(async zip=>{
  await zip.begin('before');zip.setTime('before',-1000);
  await zip.begin('after');zip.setTime('after',new Date(2040,0,2,3,4,6).getTime());
 });
 const result=spawnSync('python3',['-I','-c',`
import zipfile,struct,io,sys
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
def timestamps(info):
    extra=info.extra
    found=[]
    while extra:
        kind,length=struct.unpack_from('<HH',extra)
        body,extra=extra[4:4+length],extra[4+length:]
        if kind==0x5455:
            assert body[0]&1
            found.append(struct.unpack_from('<i',body,1)[0])
    return found
assert timestamps(z.getinfo('before'))==[-1]
assert timestamps(z.getinfo('after'))==[]
assert z.getinfo('after').date_time==(2040,1,2,3,4,6)
assert z.testzip() is None
`],{input:dates,encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
}

{
 const chunks=[];
 let resume;
 const gate=new Promise(resolve=>{resume=resolve;});
 const zip=await ZipStream.create(async bytes=>{chunks.push(bytes);if(chunks.length===3)await gate;},now,load);
 await zip.directory('first');
 await zip.directory('second');
 const acknowledged=zip.bytesWritten;
 const finish=zip.finish();
 await Promise.resolve();
 assert.equal(chunks.length,3,'Only one central-directory chunk is pending while the sink is blocked');
 assert.equal(zip.bytesWritten,acknowledged);
 resume();
 await finish;
 assert.equal(chunks.length,5);
 assert.equal(zip.bytesWritten,Buffer.concat(chunks).length);
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const big=new Uint8Array(3*1024*1024+17);for(let i=0;i<big.length;i++)big[i]=(i*2654435761>>>13)&255;
const hello=new TextEncoder().encode('hello zip\n'),unicode=new TextEncoder().encode('ünïcødé');
const modified=new Date(2020,0,2,3,4,6).getTime();
const archive=await pack(async zip=>{
 await zip.directory('a');await zip.directory('a/b');
 await zip.begin('a/b/hello.txt');await zip.write(hello);
 zip.setTime('a/b/hello.txt',modified);
 await zip.directory('later');
 await zip.begin('empty.bin');
 await zip.begin('ünï/çødé.txt');await zip.write(unicode);
 await zip.begin('big.bin');for(let at=0;at<big.length;at+=1<<20)await zip.write(big.subarray(at,at+(1<<20)));
 await assert.rejects(zip.begin('a/b/hello.txt'),/Duplicate/);
 await assert.rejects(zip.begin('../escape'),/Unsafe/);
});
const dir=mkdtempSync(join(tmpdir(),'zip-stream-'));
try{
 const file=join(dir,'out.zip');writeFileSync(file,archive);
 const python=spawnSync('python3',['-I','-c',`
import zipfile,hashlib,json,sys
z=zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps({i.filename:[hashlib.sha256(z.read(i)).hexdigest() if not i.is_dir() else None,list(i.date_time),i.is_dir()] for i in z.infolist()}))
`,file],{encoding:'utf8'});
 assert.equal(python.status,0,python.stderr);
 const listing=JSON.parse(python.stdout);
 assert.deepEqual(Object.keys(listing),['a/','a/b/','a/b/hello.txt','later/','empty.bin','ünï/çødé.txt','big.bin']);
 assert.equal(listing['a/b/hello.txt'][0],sha(hello));assert.equal(listing['big.bin'][0],sha(big));assert.equal(listing['ünï/çødé.txt'][0],sha(unicode));assert.equal(listing['empty.bin'][0],sha(new Uint8Array()));
 assert.deepEqual(listing['a/b/hello.txt'][1],[2020,1,2,3,4,6],'entry keeps its modification time');
 assert.equal(listing['later/'][2],true,'a directory added while a file is open is written after it');
 if(platform()==='darwin'){
  const out=join(dir,'ditto');const ditto=spawnSync('ditto',['-x','-k',file,out],{encoding:'utf8'});
  assert.equal(ditto.status,0,ditto.stderr);
  assert.equal(sha(readFileSync(join(out,'big.bin'))),sha(big));assert.equal(sha(readFileSync(join(out,'ünï/çødé.txt'))),sha(unicode));
  assert.ok(existsSync(join(out,'later'))&&statSync(join(out,'later')).isDirectory());
 }
 // More entries than a classic ZIP can count need the ZIP64 end records.
 const many=await pack(async zip=>{for(let i=0;i<70000;i++)await zip.begin(`f/${i}`);});
 const manyFile=join(dir,'many.zip');writeFileSync(manyFile,many);
 const count=spawnSync('python3',['-I','-c','import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(len(z.infolist()))',manyFile],{encoding:'utf8'});
 assert.equal(count.status,0,count.stderr);assert.equal(count.stdout.trim(),'70000');
}finally{rmSync(dir,{recursive:true,force:true});}
console.log(JSON.stringify({status:'PASS',scope:'Streamed stored ZIP read back by Python zipfile'+(platform()==='darwin'?' and ditto':'')}));

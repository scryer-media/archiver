import assert from 'node:assert/strict';
import {crc32, deflateRawSync} from 'node:zlib';
import {runWorker} from './lib/zip-worker-harness.mjs';

function footer(directorySize, directoryOffset) {
 const record=Buffer.alloc(22);
 record.writeUInt32LE(0x06054b50,0);
 record.writeUInt16LE(1,8);
 record.writeUInt16LE(1,10);
 record.writeUInt32LE(directorySize,12);
 record.writeUInt32LE(directoryOffset,16);
 return record;
}

const MiB=1024*1024;
const guarded=await runWorker(new File([],'virtual.zip'),'list',{
 virtualInput:{size:64*MiB+23,tail:footer(64*MiB+1,0),maxSlice:4*MiB,maxReadBytes:8*MiB}
});
assert.match(guarded.result.error,/metadata read exceeds the 64 MiB limit/);

const content=Buffer.from('abc');
function archiveWithDeclaredSize(declaredSize) {
 const name=Buffer.from('payload.bin'), encoded=deflateRawSync(content), checksum=crc32(content);
 const local=Buffer.alloc(30);
 local.writeUInt32LE(0x04034b50,0);
 local.writeUInt16LE(20,4);
 local.writeUInt16LE(8,8);
 local.writeUInt16LE(0x0021,12);
 local.writeUInt32LE(checksum,14);
 local.writeUInt32LE(encoded.length,18);
 local.writeUInt32LE(declaredSize,22);
 local.writeUInt16LE(name.length,26);
 const central=Buffer.alloc(46);
 central.writeUInt32LE(0x02014b50,0);
 central.writeUInt16LE((3<<8)|20,4);
 local.copy(central,6,4,28);
 central.writeUInt32LE((0o100644<<16)>>>0,38);
 return new File([
  local,name,encoded,central,name,footer(central.length+name.length,local.length+name.length+encoded.length)
 ],'resource.zip');
}

const exact=await runWorker(archiveWithDeclaredSize(3),'extract');
assert.equal(exact.result.error,undefined);
assert.deepEqual(Buffer.concat(exact.chunks),content);
assert.equal(exact.closed,true);
assert.equal(exact.aborted,false);

const overrun=await runWorker(archiveWithDeclaredSize(2),'extract');
assert.match(overrun.result.error,/larger than its declared uncompressed size|exceeds its declared size or quota/);
assert.ok(overrun.bytes<=2);
assert.equal(overrun.closed,false);
assert.equal(overrun.aborted,true);

const short=await runWorker(archiveWithDeclaredSize(4),'extract');
assert.match(short.result.error,/size mismatch/);
assert.equal(short.bytes,content.length);
assert.equal(short.closed,false);
assert.equal(short.aborted,true);

const source=archiveWithDeclaredSize(3);
let attemptedClose=false;
const brokenDisk=new WritableStream({
 write(){throw Error('downstream disk failure');},
 close(){attemptedClose=true;}
});
const failedWrite=await runWorker(source,'extract',{sink:brokenDisk});
assert.match(failedWrite.result.error,/downstream disk failure/);
assert.equal(attemptedClose,false);

let accepted=0, commits=0;
const brokenCommit=new WritableStream({
 write(chunk){accepted+=chunk.byteLength;},
 close(){commits++;throw Error('downstream commit failure');}
});
const failedClose=await runWorker(source,'extract',{sink:brokenCommit});
assert.match(failedClose.result.error,/downstream commit failure/);
assert.equal(accepted,content.length);
assert.equal(commits,1);

console.log('Wasm ZIP resource contracts passed for oversized metadata, declared sizes, and downstream write and close errors');

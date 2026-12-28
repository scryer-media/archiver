import type {ArchiveEntry,EntryMetadata} from '../engine/client';
export function timestamp(value:unknown):number|undefined{return typeof value==='number'&&Number.isSafeInteger(value)&&Math.abs(value)<=8.64e15?value:undefined;}
export function preserveFileMetadata(blob:Blob,name:string,metadata?:EntryMetadata):Blob{
 const modified=timestamp(metadata?.modifiedTime);return modified===undefined?blob:new File([blob],name.split('/').at(-1)!,{lastModified:modified,type:blob.type});
}
export function metadataDownload(entries:ArchiveEntry[]):Blob{
 const parts:BlobPart[]=['{"version":1,"hostMetadataApplied":false,"entries":['];let bytes=0;
 entries.forEach((entry,index)=>{const record=(index?',':'')+JSON.stringify(entry);bytes+=new TextEncoder().encode(record).length;if(bytes>64*1024*1024)throw Error('Metadata export exceeds the 64 MiB limit');parts.push(record);});parts.push(']}');return new Blob(parts,{type:'application/json'});
}

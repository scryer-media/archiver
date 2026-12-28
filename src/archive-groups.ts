export const recoveryName=(name:string)=>/\.(par2|par3|rev)$/i.test(name);
const volumeOrder=(a:File,b:File)=>a.name.localeCompare(b.name,undefined,{numeric:true});

/** Archive set stem: volume, split and recovery suffixes removed, so every part of one set shares it. */
export function archiveStem(name:string){
 let stem=name.toLowerCase();
 if(recoveryName(stem)){stem=stem.replace(/\.(par2|par3|rev)$/,'').replace(/\.vol\d+[+-]\d+$/,'').replace(/\.part\d+$/,'');}
 return stem
  .replace(/\.part\d+\.(rar|exe)$/,'')
  .replace(/\.(7z|zip|tar)\.\d{3}$/,'')
  .replace(/\.(rar|r\d\d|\d{3}|zip|z\d\d|7z|tar|tgz|tar\.[a-z0-9]+|gz|gzip|zst|zstd|br|brotli|xz|bz2|bzip2|lzma|lz4|deflate|zlib|zz|exe)$/,'');
}

/** The archive one volume belongs to, case kept: movie.part01.rar and movie.r00 give movie.rar, movie.7z.001 gives movie.7z. */
export function volumeSetName(name:string){
 let match=/^(.+)\.part\d+\.(?:rar|exe)$/i.exec(name);if(match)return match[1]+'.rar';
 match=/^(.+\.(?:7z|zip|tar))\.\d{3}$/i.exec(name);if(match)return match[1];
 match=/^(.+)\.r\d\d$/i.exec(name);if(match)return match[1]+'.rar';
 match=/^(.+)\.z\d\d$/i.exec(name);if(match)return match[1]+'.zip';
 return name;
}
/** What a PAR2 set over these files is named after: the one file or split set they all belong to, if there is one. */
export function recoverySetName(paths:string[]){
 const names=new Set(paths.filter(path=>!recoveryName(path)).map(path=>volumeSetName(path.split('/').pop()||path)));
 return names.size===1?[...names][0]:undefined;
}

export interface ArchiveGroup {name:string;files:File[];volumes:number;recovery:number;size:number}
const folderOf=(file:File)=>(file.webkitRelativePath||'').split('/').slice(0,-1).join('/');
/**
 * Files that share a stem, one list per archive: photos.zip and photos.7z are two archives, and so are two files
 * both called photos.zip in different folders. Recovery files go with the archive they are named after; when one
 * does not say which of several it protects, the files stay together so the recovery check can see all of them.
 */
function separate(set:File[]):File[][]{
 const data=set.filter(file=>!recoveryName(file.name)),names=data.map(file=>file.name.toLowerCase());
 const byFolder=new Set(names).size<names.length;
 // An old-style self-extracting RAR set is movie.exe, movie.r00, movie.r01.
 const rar=names.some(name=>/\.r\d\d$/.test(name));
 const key=(file:File,name:string)=>{const whole=volumeSetName(name.toLowerCase()).replace(/\.\d{3}$/,'');return (byFolder?folderOf(file)+'/':'')+(rar?whole.replace(/\.exe$/,'.rar'):whole);};
 const archives=new Map<string,File[]>();
 for(const file of data){const name=key(file,file.name),files=archives.get(name);if(files)files.push(file);else archives.set(name,[file]);}
 if(archives.size<2)return [set];
 for(const file of set)if(recoveryName(file.name)){
  const base=file.name.replace(/\.(par2|par3|rev)$/i,'').replace(/\.vol\d+[+-]\d+$/i,''),owner=archives.get(key(file,base));
  if(!owner)return [set];
  owner.push(file);
 }
 return [...archives.values()];
}
/** One group per archive set; recovery files join the set they protect and never form a job on their own. */
export function groupArchives(files:File[],isArchive:(name:string)=>boolean):ArchiveGroup[]{
 const sets=new Map<string,File[]>();
 for(const file of files){const key=archiveStem(file.name);const set=sets.get(key);if(set)set.push(file);else sets.set(key,[file]);}
 const groups:ArchiveGroup[]=[];
 for(const set of [...sets.values()].flatMap(separate)){
  const data=set.filter(file=>!recoveryName(file.name)).sort((a,b)=>Number(isArchive(b.name))-Number(isArchive(a.name))||volumeOrder(a,b));
  if(!data.length)continue;
  const recovery=set.length-data.length;
  groups.push({name:data[0].name,files:[...data,...set.filter(file=>recoveryName(file.name))],volumes:data.length,recovery,size:set.reduce((sum,file)=>sum+file.size,0)});
 }
 return groups.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}));
}

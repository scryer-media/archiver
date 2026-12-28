import {destinationPathRegistry} from '../engine/destination.ts';

type SaveFile={name:string;blob:Blob};
const pathParts=(name:string)=>{const parts=name.split('/');if(!name||/[\\\0:]/.test(name)||parts.some(part=>!part||part==='.'||part==='..'))throw new Error('Unsafe output path: '+name);return parts;};

/** Every path split into its parts, or an error when two of them could land on the same file or folder. */
function plan(files:SaveFile[],directories:string[]){
 const register=destinationPathRegistry(),taken=new Set<string>();
 const paths=files.map(file=>{
  const parts=pathParts(file.name);
  if(taken.has(file.name))throw new Error('Duplicate output file path: '+file.name);
  taken.add(file.name);register(file.name);
  return {file,parts};
 });
 const folders=directories.map(name=>name.replace(/\/$/,'')).map(name=>{const parts=pathParts(name);register(name);return parts;});
 const parents=[...folders,...paths.map(item=>item.parts.slice(0,-1))];
 for(const parts of parents)for(let end=1;end<=parts.length;end++)if(taken.has(parts.slice(0,end).join('/')))throw new Error('Output file and folder share the path: '+parts.slice(0,end).join('/'));
 return {paths,folders};
}

/**
 * Writes prepared files and empty folders into a new folder under `parent` and returns its name.
 * It is all or nothing: a save that fails removes the folder it made.
 */
export async function saveToNewFolder(parent:FileSystemDirectoryHandle,stem:string,files:SaveFile[],directories:string[],progress:(index:number)=>void=()=>{}):Promise<string>{
 const {paths,folders}=plan(files,directories);
 let name=stem;
 for(let attempt=2;;attempt++){
  try{await parent.getDirectoryHandle(name);}
  catch(error){const kind=(error as Error).name;if(kind==='NotFoundError')break;if(kind!=='TypeMismatchError')throw error;}
  name=`${stem} (${attempt})`;
 }
 const root=await parent.getDirectoryHandle(name,{create:true}),known=new Map<string,FileSystemDirectoryHandle>();
 const folder=async(parts:string[])=>{let path='',handle=root;for(const part of parts){path+='/'+part;let next=known.get(path);if(!next){next=await handle.getDirectoryHandle(part,{create:true});known.set(path,next);}handle=next;}return handle;};
 try{
  for(const parts of folders)await folder(parts);
  for(const [index,{file,parts}] of paths.entries()){
   progress(index);
   const handle=await (await folder(parts.slice(0,-1))).getFileHandle(parts.at(-1)!,{create:true});
   await file.blob.stream().pipeTo(await handle.createWritable());
  }
 }catch(error){
  try{await parent.removeEntry(name,{recursive:true});}
  catch{throw new Error(`${(error as Error).message}; could not remove the partial folder ${name}`);}
  throw error;
 }
 return name;
}

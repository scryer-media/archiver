const loaderLogos=['01-trace','02-unpack','03-glint','04-compress'] as const;
/** Create one animation per operation and keep it across progress updates. */
export function loaderLogo(size:28|32=28){
 const variant=loaderLogos[crypto.getRandomValues(new Uint8Array(1))[0]%loaderLogos.length];
 const logo=document.createElement('picture');
 logo.className='loader-logo';
 logo.innerHTML=`<source media="(prefers-reduced-motion: reduce)" srcset="/icon.svg"><img src="/brand/loaders/${variant}.webp" width="${size}" height="${size}" alt="">`;
 return logo;
}

/** The line icons every screen draws, by name. */
export const icon = (name:string) => ({box:'<path d="m3 7 9-4 9 4-9 4-9-4Zm0 0v10l9 4 9-4V7M12 11v10"/>',arrow:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',file:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',plus:'<path d="M12 4v16M4 12h16"/>',shield:'<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8 12 3 3 5-6"/>',folder:'<path d="M3 6h7l2 3h9v12H3Z"/>',check:'<path d="m5 12 4 4L19 6"/>',repair:'<path d="m14 6 4 4M3 21l11-11M14 3a6 6 0 0 0-4 8l-7 7a2 2 0 0 0 3 3l7-7a6 6 0 0 0 8-7l-4 4-4-4 4-4Z"/>',install:'<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 7.5v6M9.5 11l2.5 2.5 2.5-2.5M8 21h8"/>',chip:'<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>','no-upload':'<path d="M3 3l18 18M8.2 6.3A6 6 0 0 1 17.7 10H18a4 4 0 0 1 2.6 7M17 19H7a5 5 0 0 1-2.1-9.5"/>',lock:'<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',offline:'<path d="M3 3l18 18M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 3.4-2.1M2 8.8a15 15 0 0 1 4.3-2.6M13.6 7.1A15 15 0 0 1 22 8.8M12 20h.01"/>',external:'<path d="M7 17 17 7M8 7h9v9"/>',close:'<path d="M6 6l12 12M18 6 6 18"/>',alert:'<path d="M12 8v5M12 16.5h.01"/><circle cx="12" cy="12" r="9"/>',queue:'<path d="M4 6h16M4 12h16M4 18h10"/>',eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',eyeoff:'<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.9M6.6 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',copy:'<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',key:'<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M14 9l2 2"/>',stop:'<rect x="6" y="6" width="12" height="12" rx="2"/>',play:'<path d="M7 4.5v15l12-7.5Z"/>',refresh:'<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>',trash:'<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',down:'<path d="m6 9 6 6 6-6"/>',up:'<path d="m6 15 6-6 6 6"/>',left:'<path d="m15 6-6 6 6 6"/>',right:'<path d="m9 6 6 6-6 6"/>',text:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/>',code:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="m10 12-2 2.5 2 2.5M14 12l2 2.5-2 2.5"/>',sheet:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8 12h8v6H8zM12 12v6M8 15h8"/>',image:'<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',video:'<rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/>',audio:'<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',font:'<path d="M5 20 11 4h2l6 16M8 14h8"/>',database:'<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',binary:'<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',keyfile:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><circle cx="10" cy="15" r="2"/><path d="m11.5 13.5 3-3M13.5 11.5l1 1"/>',sparkle:'<path d="M10 3l1.6 4.4L16 9l-4.4 1.6L10 15l-1.6-4.4L4 9l4.4-1.6Z"/><path d="M18 14l.9 2.1L21 17l-2.1.9L18 20l-.9-2.1L15 17l2.1-.9Z"/>',skip:'<circle cx="12" cy="12" r="8"/><path d="m6.5 6.5 11 11"/>'}[name] || '') ;
export const svg=(name:string)=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon(name)}</svg>`;

const kinds:[string,string][]=[
 ['image','png jpg jpeg gif webp avif heic heif bmp tif tiff svg ico psd raw cr2 nef dng'],
 ['video','mp4 m4v mkv mov avi webm wmv flv mpg mpeg ts m2ts 3gp'],
 ['audio','mp3 m4a aac flac wav ogg oga opus wma aiff alac mid midi'],
 ['code','js mjs cjs ts tsx jsx rs go py rb php java kt swift c h cc cpp hpp cs m sh bash zsh fish ps1 bat lua pl r scala dart vue svelte html htm css scss less sql json jsonc json5 xml yaml yml toml ini cfg conf lock wat wgsl glsl'],
 ['sheet','csv tsv xls xlsx ods numbers parquet'],
 ['text','txt md markdown rst log pdf doc docx odt rtf pages epub tex nfo srt vtt ass sub'],
 ['box','zip 7z rar tar gz tgz bz2 tbz tbz2 xz txz zst zstd lz4 lzma br zlib deflate z cab iso dmg jar war apk ipa deb rpm whl gem crate nupkg par2 par3 rev'],
 ['font','ttf otf woff woff2 eot'],
 ['database','db sqlite sqlite3 mdb accdb realm'],
 ['binary','exe dll so dylib a o lib bin wasm node msi app elf class pyc'],
 ['keyfile','pem key crt cer der p12 pfx pub gpg asc sig kdbx'],
];
const byExtension=new Map(kinds.flatMap(([kind,list])=>list.split(' ').map(extension=>[extension,kind] as const)));
/** The icon for a file by its extension; anything unknown is a plain file. */
export function fileIcon(name:string){
 const base=name.slice(name.lastIndexOf('/')+1).toLowerCase(),dot=base.lastIndexOf('.');
 return dot>0?byExtension.get(base.slice(dot+1))??'file':'file';
}

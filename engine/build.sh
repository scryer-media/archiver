#!/bin/sh
set -eu
cd "$(dirname "$0")"
export RUSTC="$(rustup which rustc)"
# direct-output.pre.js names functions that Emscripten generates, so the loader is only known to
# match it for one version. After an update, record the new version there and refresh the third-party notices.
expected=$(cat emscripten-version)
actual=$(emcc -dumpversion)
if [ "${actual%-git}" != "$expected" ]; then
 echo "Emscripten $expected is required (engine/emscripten-version); found $actual" >&2
 exit 1
fi
# Both variants are finished and checked here first, so a failed build never leaves
# public/engine with a loader and Wasm files from different builds.
mkdir -p ../public/engine target
staging=$(mktemp -d target/engine-staging.XXXXXX)
trap 'rm -rf "$staging"' EXIT
build_engine() {
 suffix=$1
 export RUSTFLAGS="--remap-path-prefix=$HOME=/workspace -C target-feature=$2"
 shift 2
 # One codegen unit keeps the exports in source order. With several, the link order depends on
 # their sizes, which differ between the variants, and so would the loaders.
 cargo rustc --locked --release --target wasm32-unknown-emscripten --bin archive-engine "$@" \
 -C codegen-units=1 \
 -C link-arg=--pre-js -C link-arg=direct-output.pre.js \
 -C link-arg=-sMODULARIZE=1 -C link-arg=-sEXPORT_ES6=1 \
 -C link-arg=-sEXPORT_NAME=createArchiveModule -C link-arg=-sALLOW_MEMORY_GROWTH=1 \
 -C link-arg=-sINITIAL_MEMORY=67108864 -C link-arg=-sSTACK_SIZE=16777216 -C link-arg=-g2 -C link-arg=-sSTACK_OVERFLOW_CHECK=2 -C link-arg=-sMAXIMUM_MEMORY=1073741824 \
 -C 'link-arg=-sEXPORTED_FUNCTIONS=[_main,_engine_run,_engine_free,_engine_heap_bytes,_zip_download_new,_zip_download_free,_zip_download_lookup,_zip_download_begin,_zip_download_directory,_zip_download_time,_zip_download_write,_zip_download_end,_zip_download_finish,_zip_download_next,_zip_download_output,_zip_download_input,_zip_download_error,_malloc,_free]' \
 -C 'link-arg=-sEXPORTED_RUNTIME_METHODS=[ccall,FS,WORKERFS,UTF8ToString,HEAPU8]' \
 -C link-arg=-lworkerfs.js
 target=target/wasm32-unknown-emscripten/release
 node ../scripts/check-loader.mjs "$target/archive-engine.js"
 if [ -z "$suffix" ]; then
  cp "$target/archive-engine.js" "$staging/archive-engine.js"
 else
  cmp "$target/archive-engine.js" "$staging/archive-engine.js" || {
   echo 'Scalar and SIMD builds must share the same Emscripten loader' >&2
   exit 1
  }
 fi
 cp "$target/archive_engine.wasm" "$staging/archive_engine$suffix.wasm"
 sh ../scripts/optimize-engine.sh "$staging/archive_engine$suffix.wasm"
}
build_engine '' +simd128 --features par3-rs/wasm-simd -- -C link-arg=-msimd128
build_engine -scalar -simd128 --
cp "$staging"/archive* ../public/engine/

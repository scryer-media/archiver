#!/bin/sh
set -eu
cd "$(dirname "$0")"
export RUSTC="$(rustup which rustc)"
export RUSTFLAGS="--remap-path-prefix=$HOME=/workspace -C target-feature=+simd128"
cargo rustc --locked --release --target wasm32-unknown-emscripten --features par3-rs/wasm-simd --bin archive-engine -- \
 -C link-arg=--pre-js -C link-arg=direct-output.pre.js \
 -C link-arg=-msimd128 -C link-arg=-sMODULARIZE=1 -C link-arg=-sEXPORT_ES6=1 \
 -C link-arg=-sEXPORT_NAME=createArchiveModule -C link-arg=-sALLOW_MEMORY_GROWTH=1 \
 -C link-arg=-sINITIAL_MEMORY=67108864 -C link-arg=-sSTACK_SIZE=16777216 -C link-arg=-g2 -C link-arg=-sSTACK_OVERFLOW_CHECK=2 -C link-arg=-sMAXIMUM_MEMORY=1073741824 \
 -C 'link-arg=-sEXPORTED_FUNCTIONS=[_main,_engine_run,_engine_free,_engine_heap_bytes,_zip_download_new,_zip_download_free,_zip_download_lookup,_zip_download_begin,_zip_download_directory,_zip_download_time,_zip_download_write,_zip_download_end,_zip_download_finish,_zip_download_next,_zip_download_output,_zip_download_input,_zip_download_error,_malloc,_free]' \
 -C 'link-arg=-sEXPORTED_RUNTIME_METHODS=[ccall,FS,WORKERFS,UTF8ToString,HEAPU8]' \
 -C link-arg=-lworkerfs.js
mkdir -p ../public/engine
cp target/wasm32-unknown-emscripten/release/archive-engine.js ../public/engine/archive-engine.js
cp target/wasm32-unknown-emscripten/release/archive_engine.wasm ../public/engine/archive_engine.wasm
sh ../scripts/optimize-engine.sh ../public/engine/archive_engine.wasm

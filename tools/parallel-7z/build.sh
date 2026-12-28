#!/bin/sh
set -eu
cd "$(dirname "$0")"
cache="$PWD/../../.cache/parallel-7z"
export CARGO_TARGET_DIR="$cache/target"
export RUSTC="$(rustup which --toolchain nightly rustc)"
export RUSTFLAGS="--remap-path-prefix=$HOME=/workspace -Ctarget-feature=+simd128,+atomics,+bulk-memory,+mutable-globals -Clink-arg=-pthread"
rustup run nightly cargo rustc --locked -Zbuild-std=std,panic_abort --release --target wasm32-unknown-emscripten --bin archive-engine -- \
  -C "link-arg=-sPTHREAD_POOL_SIZE=Module['workers']" \
  -C link-arg=-sDEFAULT_PTHREAD_STACK_SIZE=2097152 -C link-arg=-sPTHREAD_POOL_SIZE_STRICT=2 \
  -C link-arg=-msimd128 -C link-arg=-sMODULARIZE=1 -C link-arg=-sEXPORT_ES6=1 \
  -C link-arg=-sEXPORT_NAME=createArchiveModule -C link-arg=-sALLOW_MEMORY_GROWTH=1 \
  -C link-arg=-sINITIAL_MEMORY=67108864 -C link-arg=-sSTACK_SIZE=16777216 \
  -C link-arg=-sSTACK_OVERFLOW_CHECK=2 -C link-arg=-sMAXIMUM_MEMORY=1073741824 \
  -C 'link-arg=-sEXPORTED_FUNCTIONS=[_main,_compress]' \
  -C 'link-arg=-sEXPORTED_RUNTIME_METHODS=[FS,WORKERFS,HEAPU8]' \
  -C link-arg=-lworkerfs.js
build="$CARGO_TARGET_DIR/wasm32-unknown-emscripten/release"
out="$cache/runtime"
mkdir -p "$out"
wasm-opt -O4 --enable-threads --enable-simd --enable-exception-handling --enable-bulk-memory \
  --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
  "$build/archive_engine.wasm" -o "$out/archive_engine.wasm"
cp "$build/archive-engine.js" "$out/archive_engine.js"

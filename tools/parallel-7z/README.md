# Parallel 7z browser prototype

This local page compresses a single file into one unencrypted LZMA2 entry.
It pins the encoder from [sevenz-turbo #58](https://github.com/scryer-media/sevenz-turbo/pull/58)
and [lzma-turbo #50](https://github.com/scryer-media/lzma-turbo/pull/50).
The normal app still uses its checked-in engine. Only the review server sends
the extra isolation headers and serves the threaded module.

## Run from the repository root

Use the project's installed npm dependencies, Rust nightly with rust-src and
the wasm32-unknown-emscripten target, Emscripten, and Binaryen's wasm-opt.
Use a recent Chromium browser with SIMD, shared memory, BYOB streams and OPFS.

```sh
sh tools/parallel-7z/build.sh
node_modules/.bin/tsc -p tools/parallel-7z
node_modules/.bin/vite --config tools/parallel-7z/vite.config.mjs --open /tools/parallel-7z/
```

Choose a file, select two or four encoder workers, then press Compress.
Start with 16 MiB blocks. Each run creates a fresh worker pool. The input
worker reuses an 8 MiB shared cache and a separate 4 MiB staging buffer.
The output uses Archiver's disk volume and write budget. Save the result
before starting another run. Cancelling terminates the worker and schedules
removal of its temporary storage.

## Check the 4 GiB boundary

For a repeatable, highly compressible input, run this in an empty directory
with about 4.1 GiB free. The changing offsets and partial tail exercise reads
past 32-bit positions. Use other data when evaluating throughput or ratio.

```sh
python3 - <<'PY'
import random, struct
size = 4 * 1024**3 + 17 * 1024**2 + 137
block = bytearray(random.Random(418).randbytes(65536) + bytes(1048576 - 65536))
with open("sample.bin", "xb") as output:
    for offset in range(0, size, len(block)):
        struct.pack_into("<Q", block, 0, offset)
        output.write(memoryview(block)[:size-offset])
PY
```

Compress sample.bin at each width and save each archive separately.
For each result, adjust the archive filename and run the following checks
beside the input.

```sh
7zz t archive.7z
7zz x -so archive.7z | cmp - sample.bin
```

Timing covers the encoder call including input reads and archive writes.
It excludes module startup, result assembly and downloads. The final Wasm
heap size excludes browser allocations. Measure process memory separately.

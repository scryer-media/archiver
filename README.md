<p align="center">
  <a href="https://archiver.scryer.media"><img src=".github/readme/hero.png" alt="Archiver" width="720"></a>
</p>

<p align="center">
  Free archive tool that runs in your browser.<br>
  Open, create and repair archives without installing anything. Your files never leave your device.
</p>

<p align="center">
  <a href="https://archiver.scryer.media"><b>archiver.scryer.media</b></a>
</p>

<p align="center">
  <a href="https://archiver.scryer.media"><img src=".github/readme/extract.png" alt="Archiver showing the contents of a ZIP file" width="720"></a>
</p>

## Features

- **Open** ZIP, 7z, RAR (including solid and RAR5), TAR, GZ, XZ, BZ2, Zstandard, Brotli, LZMA, LZ4 and ISO disc images
- **Split and protected archives**: `.part1.rar`, `.001` sets and password-protected files
- **Create** ZIP, 7z and TAR (plain or compressed), with AES-256 encryption for ZIP and 7z
- **Repair** with PAR2 and PAR3 recovery files and RAR recovery volumes, and add PAR2 recovery data to new archives
- **No size limit** beyond your free disk space
- **Works offline** once installed as an app

## Privacy

Everything runs locally in WebAssembly. There is no server-side processing, no account and no analytics. The [Content Security Policy](public/_headers) blocks requests to any other site, so files have nowhere to go. You can confirm it in your browser's developer tools: the Network tab shows no uploads.

## Development

Requires Node.js 22.18 or newer.

```sh
npm ci
npm run dev     # local dev server
npm run check   # type check and tests
npm run build   # production build in dist/
```

The archive engine is Rust compiled to WebAssembly and requires a browser with SIMD128 support. A prebuilt copy is committed in `public/engine/`. To rebuild it after changing `engine/`, install Rust with the `wasm32-unknown-emscripten` target, Emscripten and Binaryen (`wasm-opt`), then run:

```sh
sh engine/build.sh
```

The engine uses the Rust `zip` crate to read archives and create Store, Deflate, and AES-256 ZIPs. Download bundles use a streaming Rust ZIP64 writer that can wait for the browser between directory records. The tests use zip.js to check interoperability.

All Rust dependencies are pinned to exact crates.io versions in `engine/Cargo.toml`.

### Compare two engine builds

Copy the reference build's `archive-engine.js` and `archive_engine.wasm` into `.cache/simd-bench/baseline/`. Leave the candidate in `public/engine/`. Serve the repository root as static files on loopback (for example, `python3 -m http.server 8000 --bind 127.0.0.1`) and open [the benchmark](http://127.0.0.1:8000/tests/benchmark-engine.html). Keep the tab active.

The worker alternates build order, checks output bytes and reports median engine time after two warmup pairs and eight measured pairs. The input is the first 4 MiB of the reference WASM for compression and PAR2, plus the repository's RAR and PAR3 fixtures. The timings exclude startup, input staging, output comparison and browser storage.

The [metadata benchmark](http://127.0.0.1:8000/tests/benchmark-engine.html?metadata) compares ZIP and TAR listing for 1,024 short, nested and Unicode names, plus a ZIP with one stored MiB. It builds each input once with the reference engine and compares the complete inventories outside the timed interval.

For a separate 4 MiB PAR3 comparison, save the same first 4 MiB as `.cache/simd-bench/par3/sample.bin`. In that directory, use the `par3-rs` example command `par3rs create . set.par3 -s 65536 -c 8 sample.bin` and open [the PAR3 benchmark](http://127.0.0.1:8000/tests/benchmark-engine.html?par3).

## Issues

Found a bug or an archive that won't open? [Open an issue](https://github.com/scryer-media/archiver/issues). Please report security problems privately through [GitHub's security advisories](https://github.com/scryer-media/archiver/security/advisories/new).

## License

[Apache-2.0](LICENSE). Third-party license texts are in `engine/licenses/`. The RAR reader is based on unRAR, whose license allows extracting RAR files but not creating them.

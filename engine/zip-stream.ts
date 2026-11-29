// Browser sink and local-time conversion for the Rust streaming ZIP writer.
type Sink = (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;

interface ZipDownloadRuntime {
  HEAPU8: Uint8Array;
  UTF8ToString(pointer: number): string;
  _zip_download_new(dos: number, unixSeconds: number): number;
  _zip_download_free(state: number): void;
  _zip_download_input(state: number, length: number): number;
  _zip_download_output(state: number): number;
  _zip_download_error(state: number): number;
  _zip_download_lookup(state: number, length: number): number;
  _zip_download_begin(state: number, length: number): number;
  _zip_download_directory(state: number, length: number): number;
  _zip_download_time(state: number, length: number, dos: number, unixSeconds: number): number;
  _zip_download_write(state: number, length: number): number;
  _zip_download_end(state: number): void;
  _zip_download_finish(state: number): void;
  _zip_download_next(state: number): number;
}

async function loadRuntime(): Promise<ZipDownloadRuntime> {
  const version = import.meta.env.VITE_NATIVE_ENGINE_VERSION;
  const release = import.meta.env.PROD;
  const script = release ? 'archive-engine-' + version + '.js' : 'archive-engine.js';
  const url = new URL('/engine/' + script, self.location.origin).href;
  const { default: createModule } = await import(/* @vite-ignore */ url);
  return createModule({
    locateFile: (name: string) => '/engine/' + (release && name.endsWith('.wasm') ? 'archive_engine-' + version + '.wasm' : name),
    print() {},
    printErr() {},
  });
}

function timestamp(ms: number) {
  const date = new Date(ms);
  // DOS timestamps use local time and 1980-01-01 for earlier dates.
  let dos = 0x00210000;
  if (Number.isFinite(ms) && !(date.getFullYear() < 1980)) {
    const year = Math.min(date.getFullYear(), 2107);
    const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    dos = (day << 16) | time;
  }
  const seconds = Math.floor(ms / 1000);
  return { dos, unixSeconds: seconds >= 0 && seconds <= 0xffffffff ? seconds : -1 };
}

const INPUT_CHUNK = 1024 * 1024;
const encoder = new TextEncoder();

export class ZipStream {
  private offset = 0;
  private files = 0;
  private currentName?: string;
  private size = 0;
  private readonly sink: Sink;
  private readonly state: number;
  private runtime?: ZipDownloadRuntime;

  private constructor(runtime: ZipDownloadRuntime, sink: Sink, now: number) {
    const { dos, unixSeconds } = timestamp(now);
    this.sink = sink;
    this.runtime = runtime;
    this.state = runtime._zip_download_new(dos, unixSeconds);
  }

  static async create(sink: Sink, now = Date.now(), load = loadRuntime) {
    return new ZipStream(await load(), sink, now);
  }

  get current() { return this.currentName; }
  get currentSize() { return this.size; }
  get fileCount() { return this.files; }
  get bytesWritten() { return this.offset; }

  private active() {
    if (!this.runtime) throw new Error('ZIP download is already finished');
    return this.runtime;
  }

  private input(runtime: ZipDownloadRuntime, bytes: Uint8Array) {
    const pointer = runtime._zip_download_input(this.state, bytes.length);
    runtime.HEAPU8.set(bytes, pointer);
    return bytes.length;
  }

  private check(runtime: ZipDownloadRuntime, status: number) {
    if (status < 0) throw new Error(runtime.UTF8ToString(runtime._zip_download_error(this.state)));
    return status;
  }

  has(name: string) {
    const runtime = this.runtime;
    if (!runtime) return false;
    const length = this.input(runtime, encoder.encode(name));
    return this.check(runtime, runtime._zip_download_lookup(this.state, length)) === 1;
  }

  /** Updates the central-directory time even if the entry's local header was already sent. */
  setTime(name: string, ms: number) {
    const runtime = this.runtime;
    if (!runtime || !Number.isFinite(ms)) return;
    const { dos, unixSeconds } = timestamp(ms);
    this.check(runtime, runtime._zip_download_time(this.state, this.input(runtime, encoder.encode(name)), dos, unixSeconds));
  }

  private async emit(bytes: Uint8Array<ArrayBuffer>) {
    try {
      await this.sink(bytes);
      this.offset += bytes.length;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private async drain(runtime: ZipDownloadRuntime) {
    while (this.runtime) {
      const length = runtime._zip_download_next(this.state);
      if (!length) return;
      const pointer = runtime._zip_download_output(this.state);
      // A transferred stream can retain a chunk after its write promise resolves.
      await this.emit(runtime.HEAPU8.slice(pointer, pointer + length));
    }
  }

  async directory(name: string) {
    const runtime = this.active();
    this.check(runtime, runtime._zip_download_directory(this.state, this.input(runtime, encoder.encode(name))));
    await this.drain(runtime);
  }

  async begin(name: string) {
    if (this.currentName !== undefined) await this.end();
    const runtime = this.active();
    this.check(runtime, runtime._zip_download_begin(this.state, this.input(runtime, encoder.encode(name))));
    this.currentName = name;
    this.files++;
    await this.drain(runtime);
  }

  async write(chunk: Uint8Array<ArrayBuffer>) {
    if (this.currentName === undefined) throw new Error('No ZIP entry is open');
    const runtime = this.active();
    for (let start = 0; start < chunk.length; start += INPUT_CHUNK) {
      const length = this.input(runtime, chunk.subarray(start, start + INPUT_CHUNK));
      this.check(runtime, runtime._zip_download_write(this.state, length));
    }
    this.size += chunk.length;
    // The original, owned JS chunk goes to the sink. Only checksum work needs a Wasm copy.
    if (chunk.length) await this.emit(chunk);
  }

  async end() {
    if (this.currentName === undefined) return;
    const runtime = this.active();
    this.currentName = undefined;
    this.size = 0;
    runtime._zip_download_end(this.state);
    await this.drain(runtime);
  }

  async finish() {
    if (!this.runtime) return;
    await this.end();
    const runtime = this.active();
    runtime._zip_download_finish(this.state);
    try {
      await this.drain(runtime);
    } finally {
      this.dispose();
    }
  }

  dispose() {
    this.runtime?._zip_download_free(this.state);
    this.runtime = undefined;
    this.currentName = undefined;
    this.size = 0;
  }
}

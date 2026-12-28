import { destinationDirectory, destinationParent, destinationPathRegistry } from './destination';

export type OutputTotals = { totalBytes: number; totalFiles: number };

/** Shared directory semantics for the helper worker and the suspending Wasm imports. */
export class DirectorySink {
  private readonly writers = new Map<string, FileSystemWritableFileStream>();
  private readonly completed = new Set<string>();
  // Files this job created and has not committed. Only these are removed on abort.
  private readonly created = new Map<string, {directory: FileSystemDirectoryHandle; name: string}>();
  private readonly registerPath = destinationPathRegistry();
  private written = 0;
  private lastProgress = 0;
  private stopped = false;

  constructor(private root: FileSystemDirectoryHandle, private progress?: MessagePort, public totals?: OutputTotals) {}

  private report(finalizing = false, force = false) {
    if (!force && performance.now() - this.lastProgress < 250) return;
    this.lastProgress = performance.now();
    const counts = { outputBytes: this.written, writtenBytes: this.written, filesProcessed: this.completed.size, totalFiles: this.totals?.totalFiles };
    this.progress?.postMessage(finalizing
      ? { ...counts, phase: 'finalizing', message: 'Committing file to selected folder' }
      : { ...counts, phase: 'extract-output', message: 'Writing extracted bytes to selected folder', processedBytes: this.written,
          totalBytes: this.totals && this.written <= this.totals.totalBytes ? this.totals.totalBytes : undefined, unit: 'output' });
  }

  private async open(path: string) {
    const current = this.writers.get(path);
    if (current) return current;
    const {directory, name} = await destinationParent(this.root, path);
    try {
      await directory.getFileHandle(name);
      throw new Error('Extraction destination already exists: ' + path);
    } catch (error) {
      if ((error as Error).name !== 'NotFoundError') throw error;
    }
    const handle = await directory.getFileHandle(name, {create: true});
    this.created.set(path, {directory, name});
    const writer = await handle.createWritable({keepExistingData: true});
    if (this.stopped) {
      await writer.abort();
      await this.discard(path);
      throw new Error('Extraction stopped');
    }
    this.writers.set(path, writer);
    return writer;
  }

  private async commit(path: string, writer: FileSystemWritableFileStream) {
    const notice = setTimeout(() => this.report(true, true), 250);
    try {
      await writer.close();
      this.writers.delete(path);
      this.created.delete(path);
      this.completed.add(path);
    } finally { clearTimeout(notice); }
    this.report();
  }

  async perform(op: string, path: string, position: number, length: number, bytes?: Uint8Array<ArrayBuffer>) {
    if (this.stopped) throw new Error('Extraction stopped');
    if (path) this.registerPath(path);
    switch (op) {
      case 'mkdir': await destinationDirectory(this.root, path); break;
      case 'open': await this.open(path); break;
      case 'write': {
        if (bytes?.length !== length) throw new Error('Incomplete direct output buffer');
        const writer = await this.open(path);
        await writer.seek(position);
        await writer.write(bytes);
        this.written += length;
        this.report();
        break;
      }
      case 'truncate': await (await this.open(path)).truncate(length); break;
      case 'close': {
        const writer = this.writers.get(path);
        if (writer) await this.commit(path, writer);
        break;
      }
      case 'unlink': {
        const writer = this.writers.get(path);
        if (writer) { await writer.abort(); this.writers.delete(path); }
        const {directory, name} = await destinationParent(this.root, path);
        await directory.removeEntry(name);
        this.created.delete(path);
        break;
      }
      case 'finish':
        this.report(true, true);
        for (const [name, writer] of this.writers) await this.commit(name, writer);
        this.report(false, true);
        this.report(true, true);
        break;
      default: throw new Error('Unsupported direct output operation');
    }
  }

  private async discard(path: string) {
    const entry = this.created.get(path);
    this.created.delete(path);
    try { await entry?.directory.removeEntry(entry.name); } catch { /* Best effort: the file may already be gone. */ }
  }

  /** Stop the sink, drop unfinished writes and remove the files they had created. Committed files stay. */
  async abort() {
    this.stopped = true;
    const writers = Array.from(this.writers.values());
    this.writers.clear();
    if (!writers.length && !this.created.size) return;
    // An abort can itself wait on the operation which timed out.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await Promise.allSettled(writers.map(async writer => writer.abort()));
          // A created file is empty until its writer commits, so nothing of the archive is lost.
          await Promise.allSettled(Array.from(this.created.keys(), path => this.discard(path)));
        })(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 5000); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}

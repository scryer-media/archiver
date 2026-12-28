import { mountInputs } from '../../engine/input';
import { DiskVolume } from '../../engine/opfs';
import { WriteBudget, installWriteBudget } from '../../engine/output-budget';
import { createWindowReader } from '../../engine/window-reader';

interface Job { file: File; workers: number; blockMiB: number; directory: string }

self.onmessage = async ({ data }: MessageEvent<Job>) => {
  const { file, workers, blockMiB, directory } = data;
  let disk: DiskVolume | undefined;
  let reader: Awaited<ReturnType<typeof createWindowReader>>;
  try {
    if (![2, 4].includes(workers)) throw Error('Choose two or four workers');
    const url = new URL('/archive_engine.js', self.location.origin).href;
    const { default: create } = await import(/* @vite-ignore */ url);
    let failure = '';
    const module = await create({ workers, printErr: (message: string) => { failure ||= message; } });
    reader = await createWindowReader([file], 4 * 1024 ** 2);
    if (!reader) throw Error('The shared input reader is unavailable in this browser');
    const metrics = mountInputs(module, [file], ['sample.bin'], message => { failure ||= message; }, reader);
    module.FS.writeFile('/name', file.name);
    module.FS.mkdir('/out');
    installWriteBudget(module, new WriteBudget());
    disk = await DiskVolume.create(module, directory);
    disk.mount('/out');
    const start = performance.now();
    const status = module._compress(workers, blockMiB);
    const ms = performance.now() - start;
    if (status !== 0) throw Error(failure || 'Encoding failed');
    const [result] = await disk.outputs('/out');
    if (!result?.blob.size) throw Error('Missing archive');
    self.postMessage({ blob: result.blob, ms, heap: module.HEAPU8.byteLength, cache: metrics.peakCacheBytes });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    reader?.close();
    disk?.close();
  }
};

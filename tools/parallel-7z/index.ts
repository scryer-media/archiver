import { acquireStorageLease, removeStorage, type StorageLease } from '../../engine/storage';

const form = document.querySelector('form')!;
const input = document.querySelector('input')!;
const start = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
const cancel = document.querySelector<HTMLButtonElement>('button[type=button]')!;
const output = document.querySelector('output')!;
const link = document.querySelector('a')!;
let lease: StorageLease | undefined;
let worker: Worker | undefined;

function stop() {
  worker?.terminate();
  worker = undefined;
  start.disabled = false;
  cancel.disabled = true;
}

function clearResult() {
  stop();
  if (lease) void removeStorage(lease);
  lease = undefined;
  if (!link.hidden) URL.revokeObjectURL(link.href);
  link.hidden = true;
  link.removeAttribute('href');
}

function fail(message: string) {
  clearResult();
  output.value = message;
}

window.addEventListener('pagehide', clearResult);
cancel.onclick = () => fail('Cancelled');
form.onsubmit = async event => {
  event.preventDefault();
  const file = input.files?.[0];
  if (!file || start.disabled) return;
  clearResult();
  start.disabled = true;
  const workers = Number(form.querySelector<HTMLSelectElement>('#workers')!.value);
  const blockMiB = Number(form.querySelector<HTMLSelectElement>('#block')!.value);
  try {
    if (!crossOriginIsolated || !navigator.storage?.getDirectory) {
      throw Error('This prototype requires cross-origin isolation and browser file storage.');
    }
    lease = await acquireStorageLease();
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    cancel.disabled = false;
    output.value = `Compressing ${file.name} with ${workers} workers…`;
    worker.onerror = event => fail(event.message || 'Worker failed');
    worker.onmessage = ({ data }) => {
      if (data.error) return fail(data.error);
      stop();
      link.href = URL.createObjectURL(data.blob);
      link.hidden = false;
      const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);
      output.value = [
        `${file.name} · ${workers} workers · ${blockMiB} MiB blocks`,
        `${file.size.toLocaleString()} → ${data.blob.size.toLocaleString()} bytes in ${(data.ms / 1000).toFixed(3)} s`,
        `Wasm heap at finish ${mib(data.heap)} MiB · Peak input cache ${mib(data.cache)} MiB`,
      ].join('\n');
    };
    worker.postMessage({ file, workers, blockMiB, directory: lease.name });
  } catch (error) {
    fail(String(error));
  }
};

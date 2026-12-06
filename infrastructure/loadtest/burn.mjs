// A controlled CPU load for the accuracy check (E11-6): `node burn.mjs <percent> <seconds>` keeps about `percent`
// of ALL logical cores busy for `seconds` (busy workers; the share is a number of whole cores, so choose a percent
// that is a multiple of 100 / cores for a precise level). It touches nothing but the CPU.
import os from 'node:os';
import { Worker, isMainThread, workerData } from 'node:worker_threads';

if (isMainThread) {
  const percent = Number(process.argv[2]);
  const seconds = Number(process.argv[3]);
  if (
    !Number.isFinite(percent) ||
    percent <= 0 ||
    percent > 100 ||
    !Number.isFinite(seconds) ||
    seconds < 1 ||
    seconds > 3600
  ) {
    process.stderr.write(
      'usage: node burn.mjs <percent 1-100> <seconds 1-3600>\n',
    );
    process.exit(2);
  }
  const cores = os.availableParallelism();
  const workers = Math.max(1, Math.round((cores * percent) / 100));
  process.stdout.write(
    `burning ${workers} of ${cores} logical cores (about ${Math.round((workers / cores) * 100)}%) for ${seconds} s, started ${new Date().toISOString()}\n`,
  );
  for (let i = 0; i < workers; i += 1)
    new Worker(new URL(import.meta.url), { workerData: { seconds } });
} else {
  const end = Date.now() + workerData.seconds * 1000;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
}

/* global setInterval, setTimeout, clearInterval */
// E4-1 spike (SMD-35): measures the cost of reading host metrics directly from /proc and /sys on Linux at the
// default intervals. NOT shipped: it lives outside src/ and is not built. Read-only; no child process is started
// and no command line, environment or user data is read (only /proc/<pid>/stat and /proc/<pid>/statm).
//
//   node apps/agent/spikes/linux-overhead.mjs [seconds]      (default 600; run it on a real Linux host)
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

if (process.platform !== 'linux') {
  console.error('linux-overhead.mjs must run on Linux');
  process.exit(2);
}
const SECONDS = Number(process.argv[2] ?? 600);
if (!(SECONDS > 0)) {
  console.error('usage: linux-overhead.mjs [seconds]');
  process.exit(2);
}

const walls = {};
const record = (name, ms) => (walls[name] ??= []).push(ms);
const timed = async (name, fn) => {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    record(name, performance.now() - started);
  }
};
const read = (path) => fs.readFile(path, 'utf8');

let prevStat;
async function cpuMem() {
  const [stat, meminfo] = await Promise.all([
    read('/proc/stat'),
    read('/proc/meminfo'),
  ]);
  const fields = stat
    .split('\n', 1)[0]
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number);
  const total = fields.reduce((a, b) => a + b, 0);
  const idle = fields[3] + (fields[4] ?? 0);
  const pct = prevStat
    ? (100 * (total - prevStat.total - (idle - prevStat.idle))) /
      (total - prevStat.total)
    : null;
  prevStat = { total, idle };
  const kb = (key) =>
    Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? NaN);
  return { pct, usedKb: kb('MemTotal') - kb('MemAvailable') };
}

async function network() {
  const text = await read('/proc/net/dev');
  return text
    .split('\n')
    .slice(2)
    .filter(Boolean)
    .map((line) => {
      const [name, rest] = line.split(':');
      const cols = rest.trim().split(/\s+/).map(Number);
      return { name: name.trim(), rx: cols[0], tx: cols[8] };
    });
}

async function devices() {
  const [mounts, disks] = await Promise.all([
    read('/proc/mounts'),
    read('/proc/diskstats'),
  ]);
  const real = mounts
    .split('\n')
    .filter((line) => line.startsWith('/dev/'))
    .map((line) => line.split(' ')[1]);
  const usage = await Promise.all(
    real.map((mount) => fs.statfs(mount).catch(() => null)),
  );
  return {
    mounts: real.length,
    usage: usage.filter(Boolean).length,
    disks: disks.split('\n').length,
  };
}

// Process listing: pid, name (comm), CPU ticks and resident pages only.
async function processes() {
  const entries = await fs.readdir('/proc');
  const pids = entries.filter((name) => /^\d+$/.test(name));
  let read_ok = 0;
  await Promise.all(
    pids.map(async (pid) => {
      try {
        const [stat, statm] = await Promise.all([
          read(`/proc/${pid}/stat`),
          read(`/proc/${pid}/statm`),
        ]);
        const close = stat.lastIndexOf(')');
        const rest = stat.slice(close + 2).split(' ');
        void [
          stat.slice(stat.indexOf('(') + 1, close),
          Number(rest[11]) + Number(rest[12]),
          Number(statm.split(' ')[1]),
        ];
        read_ok += 1;
      } catch {
        // The process exited while reading: skipped, as the real collector will do.
      }
    }),
  );
  return { pids: pids.length, read_ok };
}

const busy = new Set();
const guarded = (name, fn) => async () => {
  if (busy.has(name)) return;
  busy.add(name);
  try {
    await fn();
  } finally {
    busy.delete(name);
  }
};
const samples = { cpu_mem: 0, slow: 0, processes: 0, devices: 0 };
let lastProcessCount = 0;
const timers = [
  setInterval(
    guarded(
      'cpu_mem',
      async () => (await timed('cpu_mem', cpuMem), (samples.cpu_mem += 1)),
    ),
    2000,
  ),
  setInterval(
    guarded(
      'slow',
      async () => (await timed('network', network), (samples.slow += 1)),
    ),
    5000,
  ),
  setInterval(
    guarded('processes', async () => {
      lastProcessCount = (await timed('processes', processes)).pids;
      samples.processes += 1;
    }),
    5000,
  ),
  setInterval(
    guarded(
      'devices',
      async () => (await timed('devices', devices), (samples.devices += 1)),
    ),
    30_000,
  ),
];

const t0 = performance.now();
const cpu0 = process.cpuUsage();
let peakRss = 0;
const rssTimer = setInterval(
  () => (peakRss = Math.max(peakRss, process.memoryUsage().rss)),
  1000,
);
await new Promise((resolve) => setTimeout(resolve, SECONDS * 1000));
for (const timer of [...timers, rssTimer]) clearInterval(timer);

const wallMs = performance.now() - t0;
const cpu = process.cpuUsage(cpu0);
const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return +(
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
  ).toFixed(2);
};
console.log(
  JSON.stringify(
    {
      mode: 'linux-proc',
      seconds: Math.round(wallMs / 1000),
      samples,
      process_count: lastProcessCount,
      total_cpu_pct_of_one_core: +(
        (100 * (cpu.user + cpu.system)) /
        1000 /
        wallMs
      ).toFixed(2),
      node_peak_rss_mb: +(peakRss / 1048576).toFixed(1),
      call_ms: Object.fromEntries(
        Object.entries(walls).map(([name, values]) => [
          name,
          { n: values.length, p50: pct(values, 0.5), p95: pct(values, 0.95) },
        ]),
      ),
    },
    null,
    2,
  ),
);
process.exit(0);

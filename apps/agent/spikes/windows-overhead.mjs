/* global setInterval, setTimeout, clearInterval, clearTimeout */
// E4-1 spike (SMD-35): measures the cost of collecting host metrics on Windows at the default intervals.
// NOT shipped: it lives outside src/ and is not built. Read-only: every external command below is a fixed
// constant with no external input; nothing here changes the host.
//
//   node apps/agent/spikes/windows-overhead.mjs <spawn|persistent|hybrid> [seconds]   (default 600)
//
// Modes: `spawn` starts powershell.exe for every cycle; `persistent` keeps one powershell.exe host and sends it
// the same fixed scripts. `hybrid` is the recommended shape: native executables run directly by node for the
// network, route and GPU queries, and one lean persistent PowerShell host only for processes and disk I/O.
// CPU/RAM always come from node:os (no PowerShell).
import { spawn } from 'node:child_process';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const MODE = process.argv[2] ?? 'spawn';
const SECONDS = Number(process.argv[3] ?? 600);
if (!['spawn', 'persistent', 'hybrid'].includes(MODE) || !(SECONDS > 0)) {
  console.error('usage: windows-overhead.mjs <spawn|persistent> [seconds]');
  process.exit(2);
}

const POWERSHELL = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const NVIDIA_SMI = `${process.env.SystemRoot}\\System32\\nvidia-smi.exe`;
const TIMEOUT_MS = 10_000;

// Fixed scripts (the full allow-list of this spike).
const SCRIPTS = {
  net: 'Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json -Compress',
  volumes:
    'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID,Size,FreeSpace | ConvertTo-Json -Compress',
  diskio:
    'Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk | Select-Object Name,DiskReadBytesPersec,DiskWriteBytesPersec | ConvertTo-Json -Compress',
  processes:
    'Get-Process -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,CPU,WorkingSet64,StartTime | ConvertTo-Json -Compress',
  procTop:
    '[Diagnostics.Process]::GetProcesses() | ForEach-Object { try { [pscustomobject]@{Id=$_.Id;N=$_.ProcessName;WS=$_.WorkingSet64;T=$_.TotalProcessorTime.TotalMilliseconds} } catch {} } | ConvertTo-Json -Compress',
  procInventory:
    '[Diagnostics.Process]::GetProcesses() | ForEach-Object { try { [pscustomobject]@{Id=$_.Id;N=$_.ProcessName;WS=$_.WorkingSet64;T=$_.TotalProcessorTime.TotalMilliseconds;S=$_.StartTime} } catch {} } | ConvertTo-Json -Compress',
  route:
    'Get-NetRoute -DestinationPrefix 0.0.0.0/0 -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1 InterfaceIndex,NextHop,RouteMetric | ConvertTo-Json -Compress',
};
const SELF_STATS =
  '$p=[Diagnostics.Process]::GetCurrentProcess(); "__stats cpu_ms=$([int]$p.TotalProcessorTime.TotalMilliseconds) ws=$($p.WorkingSet64)"';

const walls = {}; // name -> [ms]
let childCpuMs = 0; // CPU consumed by every powershell/nvidia-smi child (spawn mode: sum of lifetimes)
let peakChildWs = 0;
let failures = 0;
const record = (name, ms) => (walls[name] ??= []).push(ms);

function runOnce(file, args, name) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(file, args, { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      record(name, performance.now() - started);
      resolve(out);
    });
    child.on('error', () => {
      failures += 1;
      clearTimeout(timer);
      resolve('');
    });
  });
}

function parseStats(text) {
  const match = /__stats cpu_ms=(\d+) ws=(\d+)/.exec(text);
  return match ? { cpuMs: Number(match[1]), ws: Number(match[2]) } : undefined;
}

// --- collectors ---
let host; // persistent host state
async function startHost() {
  const child = spawn(
    POWERSHELL,
    ['-NoProfile', '-NonInteractive', '-Command', '-'],
    { windowsHide: true },
  );
  host = { child, buffer: '', waiters: [], lastCpuMs: 0 };
  child.stdout.on('data', (chunk) => {
    host.buffer += chunk;
    for (const waiter of [...host.waiters]) {
      if (host.buffer.includes(waiter.marker)) {
        host.waiters.splice(host.waiters.indexOf(waiter), 1);
        const text = host.buffer;
        host.buffer = '';
        waiter.resolve(text);
      }
    }
  });
  child.stderr.on('data', () => {});
}

let seq = 0;
function viaHost(script, name) {
  return new Promise((resolve) => {
    const started = performance.now();
    const marker = `__end${(seq += 1)}`;
    const timer = setTimeout(() => {
      failures += 1;
      resolve('');
    }, TIMEOUT_MS);
    host.waiters.push({
      marker,
      resolve: (text) => {
        clearTimeout(timer);
        record(name, performance.now() - started);
        const stats = parseStats(text);
        if (stats) {
          peakChildWs = Math.max(peakChildWs, stats.ws);
          childCpuMs += stats.cpuMs - host.lastCpuMs;
          host.lastCpuMs = stats.cpuMs;
        }
        resolve(text);
      },
    });
    host.child.stdin.write(
      `& { ${script} }\n${SELF_STATS}\nWrite-Output '${marker}'\n`,
    );
  });
}

async function powershell(scriptName) {
  const script = SCRIPTS[scriptName];
  if (MODE !== 'spawn') return viaHost(script, scriptName);
  const out = await runOnce(
    POWERSHELL,
    ['-NoProfile', '-NonInteractive', '-Command', `${script}; ${SELF_STATS}`],
    scriptName,
  );
  const stats = parseStats(out);
  if (stats) {
    childCpuMs += stats.cpuMs;
    peakChildWs = Math.max(peakChildWs, stats.ws);
  }
  return out;
}

let prevCpu = os.cpus();
function cpuPercent() {
  const now = os.cpus();
  let idle = 0;
  let total = 0;
  now.forEach((cpu, i) => {
    const before = prevCpu[i];
    if (!before) return;
    for (const key of Object.keys(cpu.times))
      total += cpu.times[key] - before.times[key];
    idle += cpu.times.idle - before.times.idle;
  });
  prevCpu = now;
  return total > 0 ? (100 * (total - idle)) / total : null;
}

const NVIDIA_ARGS = [
  '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu',
  '--format=csv,noheader,nounits',
];
const busy = new Set();
const guarded = (name, fn) => async () => {
  if (busy.has(name)) return; // overlap guard, as the real scheduler will do
  busy.add(name);
  try {
    await fn();
  } finally {
    busy.delete(name);
  }
};

const samples = { cpu_mem: 0, slow: 0, processes: 0, devices: 0 };
const NETSTAT = `${process.env.SystemRoot}\\System32\\NETSTAT.EXE`;
const NETSH = `${process.env.SystemRoot}\\System32\\netsh.exe`;
const ROUTE = `${process.env.SystemRoot}\\System32\\ROUTE.EXE`;
const hybrid = MODE === 'hybrid';
const slowCycle = async () => {
  if (hybrid) await runOnce(NETSTAT, ['-e'], 'netstat');
  else await powershell('net');
  await runOnce(NVIDIA_SMI, NVIDIA_ARGS, 'nvidia-smi');
  samples.slow += 1;
};
// One process listing per 5 s feeds both the top-N (5 s) and the inventory (30 s): the listing is the cost.
const processCycle = async () => {
  await powershell(hybrid ? 'procTop' : 'processes');
  samples.processes += 1;
};
const deviceCycle = async () => {
  if (hybrid) {
    await runOnce(
      NETSH,
      ['interface', 'ipv4', 'show', 'subinterfaces'],
      'netsh',
    );
    await powershell('diskio');
    await powershell('procInventory');
  } else {
    await powershell('volumes');
    await powershell('diskio');
    await powershell('route');
  }
  samples.devices += 1;
};
const timers = [
  setInterval(() => {
    cpuPercent();
    os.freemem();
    samples.cpu_mem += 1;
  }, 2000),
  setInterval(guarded('slow', slowCycle), 5000),
  setInterval(guarded('processes', processCycle), 5000),
  setInterval(guarded('devices', deviceCycle), 30_000),
];
if (hybrid) {
  timers.push(
    setInterval(
      guarded('route', async () => {
        await runOnce(ROUTE, ['print', '-4'], 'route');
      }),
      60_000,
    ),
  );
}

if (MODE !== 'spawn') await startHost();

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
const nodeCpuMs = (cpu.user + cpu.system) / 1000;
if (host) host.child.kill();

// Native executables are started by node, so their CPU is not visible to it: estimated from the per-call
// benchmark (cpu ms per call) times the number of calls made in this run.
const NATIVE_CPU_MS = {
  'nvidia-smi': 29.7,
  netstat: 9.4,
  netsh: 64.1,
  route: 43.8,
};
const nativeCpuMs = Object.entries(NATIVE_CPU_MS).reduce(
  (sum, [name, cost]) => sum + (walls[name]?.length ?? 0) * cost,
  0,
);
const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0,
  );
};
const summary = {
  mode: MODE,
  seconds: Math.round(wallMs / 1000),
  samples,
  failures,
  node_cpu_pct_of_one_core: +((100 * nodeCpuMs) / wallMs).toFixed(2),
  child_cpu_pct_of_one_core: +((100 * childCpuMs) / wallMs).toFixed(2),
  native_cpu_pct_estimated: +((100 * nativeCpuMs) / wallMs).toFixed(2),
  total_cpu_pct_of_one_core: +(
    (100 * (nodeCpuMs + childCpuMs + nativeCpuMs)) /
    wallMs
  ).toFixed(2),
  node_peak_rss_mb: +(peakRss / 1048576).toFixed(1),
  child_peak_working_set_mb: +(peakChildWs / 1048576).toFixed(1),
  call_ms: Object.fromEntries(
    Object.entries(walls).map(([name, values]) => [
      name,
      { n: values.length, p50: pct(values, 0.5), p95: pct(values, 0.95) },
    ]),
  ),
};
console.log(JSON.stringify(summary, null, 2));
process.exit(0);

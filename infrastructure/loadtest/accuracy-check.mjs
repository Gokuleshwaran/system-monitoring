// Compares what the real agent reports about THIS host with what the operating system says (E11-6). Run it on each
// real host of the hardware matrix: `node infrastructure/loadtest/accuracy-check.mjs` (needs `pnpm build`, or point
// AGENT_DIR at an extracted agent archive). It reads only; it sends nothing. For live CPU and memory values use the
// controlled load in docs/testing/integrity-and-accuracy.md (`burn.mjs`).
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { compareIdentity, formatRows, verdict } from './accuracy-lib.mjs';

const agentDir = resolve(process.env['AGENT_DIR'] ?? 'apps/agent');
const run = spawnSync(
  process.execPath,
  [join(agentDir, 'dist', 'index.js'), 'diagnostics'],
  {
    env: {
      ...process.env,
      API_BASE_URL:
        process.env['API_BASE_URL'] ?? 'https://monitoring.example.test',
    },
    encoding: 'utf8',
    timeout: 60_000,
  },
);
if (run.status !== 0) {
  process.stderr.write(
    `accuracy-check: the agent diagnostics failed: ${(run.stderr || '').slice(-300)}\n`,
  );
  process.exit(2);
}
const diagnostics = JSON.parse(run.stdout);

function osProcessCount() {
  if (process.platform === 'linux')
    return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).length;
  if (process.platform === 'win32') {
    const out = spawnSync('tasklist', ['/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    return out.status === 0
      ? out.stdout.split(/\r?\n/).filter((l) => l.trim() !== '').length
      : null;
  }
  return null;
}
function osPrettyName() {
  if (process.platform !== 'linux') return null;
  try {
    const m = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(
      readFileSync('/etc/os-release', 'utf8'),
    );
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

const rows = compareIdentity(
  { ...diagnostics.host_identity, primaryIp: diagnostics.primary_ipv4?.ipv4 },
  {
    hostname: os.hostname(),
    cpuCores: os.availableParallelism(),
    ramTotalBytes: os.totalmem(),
    processCount: osProcessCount(),
    osVersion: osPrettyName(),
    primaryIp: null,
  },
);
process.stdout.write(
  `Agent ${diagnostics.agent_version} on ${diagnostics.platform.adapter} (${diagnostics.platform.os_release})\n${formatRows(rows)}\n`,
);
const collectors = (diagnostics.collectors ?? []).filter(
  (c) => c.status !== 'ok',
);
if (collectors.length > 0)
  process.stdout.write(
    `Collectors not ok: ${collectors.map((c) => `${c.id} (${c.reason ?? c.status})`).join(', ')}\n`,
  );
process.exit(verdict(rows));

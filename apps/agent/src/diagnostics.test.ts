import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AGENT_CONFIG } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import type { Collector } from './collectors/types.js';
import { ok, unavailable } from './collectors/types.js';
import { buildDiagnostics } from './diagnostics.js';
import { Agent } from './lifecycle/agent.js';
import { noopLogger } from './logging/types.js';
import { AGENT_VERSION } from './version.js';

const here = dirname(fileURLToPath(import.meta.url));

const collectors: Collector[] = [
  { id: 'linux.cpu', group: 'fast', collect: () => Promise.resolve(ok(12.5)) },
  {
    id: 'linux.gpu',
    group: 'slow',
    collect: () => Promise.resolve(unavailable('unsupported')),
  },
  {
    id: 'linux.disk',
    group: 'devices',
    collect: () => Promise.resolve(unavailable('permission_denied')),
  },
  {
    id: 'linux.broken',
    group: 'slow',
    collect: () => Promise.reject(new Error('boom')),
  },
];

describe('diagnostics report (AC4)', () => {
  const agent = new Agent({ platform: 'linux', collectors }, noopLogger);

  it('prints version, OS, address, interval settings and each collector status', async () => {
    const report = await buildDiagnostics({
      agent,
      config: DEFAULT_AGENT_CONFIG,
      configFileLoaded: false,
      primaryIp: { status: 'detected', ipv4: '192.0.2.10', interface: 'eth0' },
      now: new Date('2026-12-04T10:00:00.000Z'),
    });
    expect(report.agent_version).toBe(AGENT_VERSION);
    expect(report.generated_at).toBe('2026-12-04T10:00:00.000Z');
    expect(report.platform.adapter).toBe('linux');
    expect(report.platform.os.length).toBeGreaterThan(0);
    expect(report.primary_ipv4).toEqual({
      status: 'detected',
      ipv4: '192.0.2.10',
      interface: 'eth0',
    });
    expect(report.config.intervals_s).toEqual(DEFAULT_AGENT_CONFIG.intervals_s);
    expect(report.collectors).toEqual([
      { id: 'linux.cpu', group: 'fast', status: 'ok' },
      {
        id: 'linux.gpu',
        group: 'slow',
        status: 'unavailable',
        reason: 'unsupported',
      },
      {
        id: 'linux.disk',
        group: 'devices',
        status: 'unavailable',
        reason: 'permission_denied',
      },
      {
        id: 'linux.broken',
        group: 'slow',
        status: 'unavailable',
        reason: 'error',
      },
    ]);
  });

  it('says plainly when the address is not detected yet, and never includes metric values', async () => {
    const report = await buildDiagnostics({
      agent,
      config: DEFAULT_AGENT_CONFIG,
      configFileLoaded: true,
    });
    expect(report.primary_ipv4.status).toBe('not_detected');
    expect(JSON.stringify(report)).not.toContain('12.5');
    expect(report.config.file_loaded).toBe(true);
  });

  it('the agent version equals package.json', () => {
    const pkg = JSON.parse(
      readFileSync(join(here, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(AGENT_VERSION).toBe(pkg.version);
  });

  it('modifies nothing: the module uses no file-writing or process-changing API', () => {
    const source = readFileSync(join(here, 'diagnostics.ts'), 'utf8');
    const forbidden =
      /writeFile|appendFile|createWriteStream|mkdir|unlink|rmSync|renameSync|chmod|child_process|execFile|spawn|process\.exit/;
    expect(forbidden.test(source)).toBe(false);
  });
});

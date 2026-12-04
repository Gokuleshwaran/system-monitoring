import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseMachineIp } from '@smd/validation';
import { describe, expect, it } from 'vitest';
import { classifyReadError } from '../collectors/read-error.js';
import { ok, unavailable } from '../collectors/types.js';
import type { Collector, CollectorResult } from '../collectors/types.js';
import { expectCollectorContract } from './collector-contract.js';
import {
  FIXTURE_ROOT,
  errnoError,
  loadFixture,
  loadJsonFixture,
} from './fixtures.js';

function allFixtures(dir: string = FIXTURE_ROOT): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? allFixtures(path) : [path];
  });
}

const relativeName = (file: string) =>
  relative(FIXTURE_ROOT, file).replaceAll('\\', '/');

describe('classifyReadError', () => {
  it('maps access errors to permission_denied', () => {
    expect(classifyReadError(errnoError('EACCES'))).toBe('permission_denied');
    expect(classifyReadError(errnoError('EPERM'))).toBe('permission_denied');
  });
  it('maps a missing source to unsupported', () => {
    expect(classifyReadError(errnoError('ENOENT'))).toBe('unsupported');
  });
  it('maps anything else to error, including non-errors', () => {
    expect(classifyReadError(errnoError('EIO'))).toBe('error');
    expect(classifyReadError(new Error('boom'))).toBe('error');
    expect(classifyReadError('text')).toBe('error');
    expect(classifyReadError(null)).toBe('error');
  });
});

describe('fixtures', () => {
  const files = allFixtures();

  it('cover every source the collectors need', () => {
    const names = files.map(relativeName);
    for (const expected of [
      'linux/proc-stat.txt',
      'linux/proc-meminfo.txt',
      'linux/proc-loadavg.txt',
      'linux/proc-net-dev.txt',
      'linux/proc-net-route.txt',
      'linux/proc-diskstats.txt',
      'linux/proc-pid-1234-stat.txt',
      'linux/proc-pid-1234-status.txt',
      'windows/net-adapter-statistics.json',
      'windows/net-route.json',
      'windows/disk-volumes.json',
      'windows/process-table.tsv',
      'windows/netstat-e.txt',
      'nvidia/two-gpus.csv',
      'nvidia/driver-missing.txt',
      'nvidia/permission-denied.txt',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('cover the scenarios: multiple interfaces, counter reset, malformed, missing GPU, permission denied', () => {
    expect(loadFixture('linux/proc-net-dev.txt')).toContain('eth1');
    expect(loadJsonFixture('windows/net-adapter-statistics.json')).toHaveLength(
      3,
    );
    // A counter reset: the later /proc/stat reading is smaller than the earlier one.
    const total = (text: string) =>
      (text.split('\n')[0] ?? '')
        .split(/\s+/)
        .slice(1)
        .reduce((sum, field) => sum + Number(field), 0);
    expect(total(loadFixture('linux/proc-stat-after-reset.txt'))).toBeLessThan(
      total(loadFixture('linux/proc-stat.txt')),
    );
    expect(loadFixture('windows/process-table-malformed.txt')).not.toContain(
      '\t',
    );
    expect(
      Number.isNaN(
        Number(loadFixture('linux/proc-stat-malformed.txt').split(/\s+/)[1]),
      ),
    ).toBe(true);
    expect(loadFixture('nvidia/driver-missing.txt')).toContain('NVIDIA driver');
    expect(loadFixture('nvidia/permission-denied.txt')).toContain(
      'Insufficient Permissions',
    );
  });

  it('are sanitized: only documentation IPs, no user paths or real host names', () => {
    const allowed = ['192.0.2.', '198.51.100.', '203.0.113.'];
    for (const file of files) {
      const text = loadFixture(relativeName(file));
      // Every token that is a valid machine address (checked by the shared utility) must be a documentation one.
      for (const token of text.split(/[\s",[\]]+/)) {
        if (parseMachineIp(token).ok) {
          expect(
            allowed.some((prefix) => token.startsWith(prefix)),
            `${relativeName(file)}: ${token}`,
          ).toBe(true);
        }
      }
      expect(text, relativeName(file)).not.toMatch(
        /C:\\Users|\/home\/|\/Users\//i,
      );
      expect(text, relativeName(file)).not.toMatch(
        /\.(local|lan|corp|internal)\b/i,
      );
    }
  });
});

describe('expectCollectorContract', () => {
  const make = (
    run: () => Promise<CollectorResult<number>>,
  ): Collector<number> => ({
    id: 'test.example',
    group: 'fast',
    collect: run,
  });

  it('passes a collector that handles all scenarios', async () => {
    await expectCollectorContract<number>({
      healthy: () => make(async () => ok(1)),
      permissionDenied: () =>
        make(async () => unavailable('permission_denied')),
      malformed: () => make(async () => unavailable('error')),
      missing: () => make(async () => unavailable('unsupported')),
    });
  });

  it('fails a collector that reports a value when access is denied', async () => {
    await expect(
      expectCollectorContract<number>({
        healthy: () => make(async () => ok(1)),
        permissionDenied: () => make(async () => ok(0)),
        malformed: () => make(async () => unavailable('error')),
      }),
    ).rejects.toThrow();
  });

  it('fails a collector that throws on malformed output', async () => {
    await expect(
      expectCollectorContract<number>({
        healthy: () => make(async () => ok(1)),
        permissionDenied: () =>
          make(async () => unavailable('permission_denied')),
        malformed: () =>
          make(async () => {
            throw new Error('parse failed');
          }),
      }),
    ).rejects.toThrow();
  });
});

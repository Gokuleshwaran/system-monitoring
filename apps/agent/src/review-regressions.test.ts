// Regression tests for the findings of the whole-epic code review (E4).
import { describe, expect, it } from 'vitest';
import { ok, unavailable } from './collectors/types.js';
import { createLogger } from './logging/logger.js';
import { noopLogger } from './logging/types.js';
import { redactText } from './logging/redact.js';
import { truncateToBytes } from './logging/rotating-file.js';
import { Normalizer } from './normalize/normalizer.js';
import { detectPrimaryIp } from './network/primary-ip.js';

describe('free-text redaction covers prefixed credential names', () => {
  it.each([
    'access_token=abc123',
    'refresh_token: abc123',
    'client_secret=abc123',
    'x-api-key: abc123',
    'db_password=abc123',
    'Authorization: abc123',
  ])('%s', (text) => {
    const out = redactText(`request failed (${text}, retrying)`);
    expect(out).not.toContain('abc123');
    expect(out).toContain('[redacted]');
  });
  it('leaves ordinary text alone', () => {
    expect(redactText('tokens per second: fast')).toBe(
      'tokens per second: fast',
    );
    expect(redactText('interface eth0 is up')).toBe('interface eth0 is up');
  });
});

describe('repeat suppression keeps distinct collector and address events', () => {
  function logger() {
    const lines: Record<string, unknown>[] = [];
    let time = Date.parse('2026-12-04T10:00:00Z');
    const log = createLogger({
      level: 'debug',
      write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
      now: () => new Date((time += 1000)),
      repeatWindowMs: 60_000,
    });
    return { log, lines };
  }

  it('writes failure milestones 1, 3 and 10 within the window', () => {
    const { log, lines } = logger();
    for (const count of [1, 3, 10]) {
      log.log('error', 'collector', 'Collector x failed', {
        consecutive_failures: count,
      });
    }
    expect(lines.map((l) => l['consecutive_failures'])).toEqual([1, 3, 10]);
  });

  it('writes every address change, not only the first', () => {
    const { log, lines } = logger();
    log.log('warn', 'network', 'Primary IPv4 changed', {
      previous: 'A',
      current: 'B',
    });
    log.log('warn', 'network', 'Primary IPv4 changed', {
      previous: 'B',
      current: 'C',
    });
    expect(lines).toHaveLength(2);
  });

  it('still collapses identical lines and lines whose numbers change in other components', () => {
    const { log, lines } = logger();
    for (let i = 0; i < 5; i += 1) {
      log.log('warn', 'scheduler', 'Task x is still running', {
        skipped_runs: i,
      });
      log.log('error', 'collector', 'same', { consecutive_failures: 1 });
    }
    expect(lines.filter((l) => l['component'] === 'scheduler')).toHaveLength(1);
    expect(lines.filter((l) => l['component'] === 'collector')).toHaveLength(1);
  });
});

describe('truncateToBytes', () => {
  it('holds the byte limit for multi-byte text and never splits a character', () => {
    const text = 'Ошибка'.repeat(500);
    const cut = truncateToBytes(text, 1000);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(1000);
    expect(cut).not.toContain('�');
    expect(text.startsWith(cut)).toBe(true);
  });
  it('returns short text unchanged', () => {
    expect(truncateToBytes('abc', 10)).toBe('abc');
  });
});

describe('rate baselines survive an unavailable cycle', () => {
  const nic = (bytes: number) =>
    ok([{ device: 'eth0', rxBytes: bytes, txBytes: bytes }]);
  const none = {
    volumes: unavailable('unsupported'),
    gpus: unavailable('unsupported'),
  };
  const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s));

  it('keeps device baselines through one timed-out reading', () => {
    const n = new Normalizer(noopLogger);
    n.devices(at(0), { ...none, nics: nic(0) });
    n.devices(at(30), { ...none, nics: unavailable('error', 'timed out') });
    const next = n.devices(at(60), { ...none, nics: nic(60_000) });
    expect(next[0]).toMatchObject({ rx_bps: 1000 });
  });
});

describe('rates use the monotonic reading, not the wall clock', () => {
  it('is not distorted by a wall-clock step', () => {
    const n = new Normalizer(noopLogger);
    const net = (bytes: number) => ({
      gpu: unavailable('unsupported'),
      diskIo: unavailable('unsupported'),
      volumes: unavailable('unsupported'),
      net: ok({ rxBytes: bytes, txBytes: bytes }),
    });
    n.slow(new Date('2026-12-04T10:00:00Z'), net(0), 0);
    // 5 s of real time passed, but the wall clock jumped forward a minute.
    const sample = n.slow(new Date('2026-12-04T10:01:05Z'), net(5000), 5000);
    expect(sample?.net_rx_bps).toBe(1000);
  });
});

describe('primary address detection never throws', () => {
  it('reports unreadable interface addresses as not detected', async () => {
    const result = await detectPrimaryIp({
      defaultRouteInterface: async () => 'eth0',
      interfaces: () => {
        throw new Error('network reconfiguring');
      },
    });
    expect(result).toMatchObject({ ok: false });
  });
});

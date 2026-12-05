import { describe, expect, it } from 'vitest';
import { createSecurityAudit } from './security-audit.js';
import type { SecurityEvent } from './security-audit.js';

function setup(fail = false) {
  let t = 0;
  const written: SecurityEvent[] = [];
  const warnings: unknown[] = [];
  const audit = createSecurityAudit({
    sink: {
      record: (event) => {
        if (fail) return Promise.reject(new Error('db down'));
        written.push(event);
        return Promise.resolve();
      },
    },
    logger: { warn: (...args: unknown[]) => void warnings.push(args) } as never,
    now: () => t,
  });
  return { audit, written, warnings, advance: (ms: number) => (t += ms) };
}

const ctx = { sourceIp: '203.0.113.9', requestId: 'r1' };

describe('security audit aggregation', () => {
  it('writes the first event at once and counts the rest of the minute into one row', async () => {
    const { audit, written, advance } = setup();
    audit.note('auth.throttled', ctx);
    await Promise.resolve();
    expect(written).toHaveLength(1);
    expect(written[0]?.count).toBe(1);
    for (let i = 0; i < 50; i += 1) audit.note('auth.throttled', ctx);
    expect(written).toHaveLength(1);
    advance(60_000);
    await audit.flush();
    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject({ kind: 'auth.throttled', count: 50 });
  });

  it('carries the pending count into the next window when a new event arrives after it', async () => {
    const { audit, written, advance } = setup();
    audit.note('auth.throttled', ctx);
    audit.note('auth.throttled', ctx);
    audit.note('auth.throttled', ctx);
    advance(61_000);
    audit.note('auth.throttled', ctx);
    await Promise.resolve();
    expect(written.map((e) => e.count)).toEqual([1, 3]);
  });

  it('keeps kinds and sources apart', async () => {
    const { audit, written } = setup();
    audit.note('auth.throttled', ctx);
    audit.note('auth.throttled', { sourceIp: '203.0.113.10' });
    audit.note('enrollment.throttled', ctx);
    audit.note('agent.rate_limited', { agentId: 'a1', sourceIp: '10.0.0.1' });
    await Promise.resolve();
    expect(written).toHaveLength(4);
  });

  it('never throws or changes behavior when the write fails, and logs only the kind', async () => {
    const { audit, warnings } = setup(true);
    expect(() =>
      audit.note('authz.denied', { userId: 'u', sourceIp: '1.2.3.4' }),
    ).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(JSON.stringify(warnings)).toContain('authz.denied');
    expect(JSON.stringify(warnings)).not.toContain('1.2.3.4');
  });

  it('flushes nothing when nothing is pending', async () => {
    const { audit, written, advance } = setup();
    audit.note('auth.throttled', ctx);
    advance(61_000);
    await audit.flush();
    await Promise.resolve();
    expect(written).toHaveLength(1);
  });
});

import { describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../db/database.js';
import { runCycle } from './cycle.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

function db(handlers: Record<string, unknown[]>): {
  db: Queryable;
  texts: string[];
} {
  const texts: string[] = [];
  return {
    texts,
    db: {
      async query(text: string) {
        texts.push(text);
        for (const [needle, rows] of Object.entries(handlers))
          if (text.includes(needle)) return rows;
        return [];
      },
    } as unknown as Queryable,
  };
}

describe('runCycle', () => {
  it('does nothing and reads nothing when another worker holds the lease', async () => {
    const d = db({});
    const result = await runCycle({
      db: d.db,
      lease: {
        holder: 'x',
        acquire: async () => false,
        release: async () => undefined,
      },
      logger,
    });
    expect(result.status).toBe('not_leader');
    expect(d.texts).toEqual([]);
  });
  it('plans an offline alert and passes the actions to apply', async () => {
    const now = 1_700_000_000_000;
    const d = db({
      'from app.alert_rules': [
        {
          rule_key: 'offline',
          metric: 'heartbeat_age_s',
          subject_kind: 'machine',
          warning_threshold: null,
          critical_threshold: 45,
          window_seconds: 0,
          clear_points: 2,
          cooldown_seconds: 900,
          version: 1,
        },
      ],
      'from app.machines': [
        { ip: '10.0.0.5', age_s: 100, db_now_ms: String(now) },
      ],
    });
    const apply = vi.fn(async () => ({ ok: 1 }));
    const result = await runCycle({
      db: d.db,
      lease: {
        holder: 'x',
        acquire: async () => true,
        release: async () => undefined,
      },
      logger,
      apply,
    });
    expect(result).toMatchObject({
      status: 'evaluated',
      machines: 1,
      observations: 1,
      breaches: 1,
      actions: 1,
      outcomes: { ok: 1 },
    });
    expect(apply).toHaveBeenCalledOnce();
    const sent = (
      apply.mock.calls[0] as unknown as [
        { kind: string; rule_key: string; severity: string }[],
      ]
    )[0];
    expect(sent[0]).toMatchObject({
      kind: 'open',
      rule_key: 'offline',
      severity: 'critical',
    });
  });
  it('makes no write: only select statements run', async () => {
    const d = db({});
    await runCycle({
      db: d.db,
      lease: {
        holder: 'x',
        acquire: async () => true,
        release: async () => undefined,
      },
      logger,
    });
    for (const text of d.texts)
      expect(text.trim().toLowerCase()).toMatch(/^select/);
  });
  it('lets a read failure propagate so the cycle is marked failed', async () => {
    const failing = {
      async query() {
        throw new Error('db down');
      },
    } as unknown as Queryable;
    await expect(
      runCycle({
        db: failing,
        lease: {
          holder: 'x',
          acquire: async () => true,
          release: async () => undefined,
        },
        logger,
      }),
    ).rejects.toThrow('db down');
  });
  it('does not call apply when there is nothing to do', async () => {
    const d = db({});
    const apply = vi.fn(async () => ({}));
    await runCycle({
      db: d.db,
      lease: {
        holder: 'x',
        acquire: async () => true,
        release: async () => undefined,
      },
      logger,
      apply,
    });
    expect(apply).not.toHaveBeenCalled();
  });
});

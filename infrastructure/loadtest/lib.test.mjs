import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildReport,
  createCounters,
  createRandom,
  formatReport,
  inOutage,
  outageAgentCount,
  parseSettings,
  percentile,
  recordResult,
} from './lib.mjs';

const env = {
  SIM_BASE_URL: 'https://stack.example.test',
  SIM_JWT_SECRET: 'test-only',
  SIM_SUPABASE_URL: 'https://abcdefgh.supabase.co',
  SIM_ADMIN_USER_ID: 'a0000000-0000-4000-8000-000000000001',
};

describe('createRandom and percentile', () => {
  it('repeats for a seed and stays in [0, 1)', () => {
    const a = createRandom(3);
    const b = createRandom(3);
    for (let i = 0; i < 100; i += 1) {
      const n = a();
      assert.equal(n, b());
      assert.ok(n >= 0 && n < 1);
    }
  });
  it('percentile uses the nearest rank and is null for no data', () => {
    assert.equal(percentile([], 95), null);
    assert.equal(percentile([5], 50), 5);
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(values, 50), 50);
    assert.equal(percentile(values, 95), 95);
    assert.equal(percentile(values, 100), 100);
    assert.equal(percentile([3, 1, 2], 100), 3);
  });
});

describe('parseSettings', () => {
  it('uses defaults and reads the environment', () => {
    const s = parseSettings([], env);
    assert.equal(s.agents, 10);
    assert.equal(s.baseUrl, env.SIM_BASE_URL);
    assert.equal(s.duplicateRate, 0);
    assert.equal(s.revokeAtEnd, false);
  });
  it('reads options', () => {
    const s = parseSettings(
      [
        '--agents',
        '100',
        '--seconds',
        '300',
        '--duplicate-rate',
        '0.05',
        '--revoke-at-end',
        '--report',
        'r.json',
      ],
      env,
    );
    assert.equal(s.agents, 100);
    assert.equal(s.seconds, 300);
    assert.equal(s.duplicateRate, 0.05);
    assert.equal(s.revokeAtEnd, true);
    assert.equal(s.reportFile, 'r.json');
  });
  it('refuses bad values, unknown options and a missing setting', () => {
    assert.throws(() => parseSettings(['--agents', '0'], env), /--agents/);
    assert.throws(() => parseSettings(['--agents', '1000'], env), /--agents/);
    assert.throws(() => parseSettings(['--agents', '2.5'], env), /integer/);
    assert.throws(
      () => parseSettings(['--duplicate-rate', '2'], env),
      /--duplicate-rate/,
    );
    assert.throws(() => parseSettings(['--nope', '1'], env), /unknown option/);
    assert.throws(
      () => parseSettings([], { ...env, SIM_JWT_SECRET: '' }),
      /SIM_JWT_SECRET/,
    );
    assert.throws(
      () => parseSettings([], { ...env, SIM_BASE_URL: 'stack' }),
      /http/,
    );
  });
  it('refuses a base URL that looks like production', () => {
    assert.throws(
      () =>
        parseSettings([], {
          ...env,
          SIM_BASE_URL: 'https://monitor.production.example.com',
        }),
      /production/,
    );
  });
});

describe('counters and report', () => {
  it('counts ok, already accepted, expected and unexpected rejections and errors apart', () => {
    const c = createCounters();
    recordResult(c, 'metrics', { status: 200, ms: 10 });
    recordResult(c, 'metrics', { status: 200, ms: 12, alreadyAccepted: true });
    recordResult(c, 'metrics', { status: 400, ms: 5, expected: true });
    recordResult(c, 'metrics', { status: 429, ms: 5 });
    recordResult(c, 'metrics', { status: 0, ms: 20000, error: 'timed out' });
    const k = c.kinds.metrics;
    assert.equal(k.sent, 5);
    assert.equal(k.ok, 2);
    assert.equal(k.alreadyAccepted, 1);
    assert.equal(k.expectedRejected, 1);
    assert.deepEqual(k.rejected, { 429: 1 });
    assert.equal(k.errors, 1);
  });
  it('an expected rejection never counts as a failure, an unexpected one does', () => {
    const settings = parseSettings([], env);
    const clean = createCounters();
    recordResult(clean, 'metrics', { status: 200, ms: 10 });
    recordResult(clean, 'metrics', { status: 400, ms: 4, expected: true });
    assert.equal(
      buildReport(clean, { elapsedSeconds: 10, settings }).verdict,
      'clean',
    );
    const bad = createCounters();
    recordResult(bad, 'metrics', { status: 500, ms: 4 });
    const report = buildReport(bad, { elapsedSeconds: 10, settings });
    assert.equal(report.verdict, 'unexpected failures');
    assert.equal(report.unexpected_failures, 1);
  });
  it('reports latency percentiles and the request rate, and formats a readable summary', () => {
    const settings = parseSettings(['--agents', '2'], env);
    const c = createCounters();
    for (let i = 1; i <= 100; i += 1)
      recordResult(c, 'heartbeat', { status: 200, ms: i });
    const report = buildReport(c, { elapsedSeconds: 10, settings });
    assert.equal(report.endpoints.heartbeat.latency_ms.p95, 95);
    assert.equal(report.requests_per_second, 10);
    const text = formatReport(report);
    assert.match(text, /heartbeat/);
    assert.match(text, /Verdict: clean/);
  });
});

describe('outages', () => {
  it('chooses the first agents by share, deterministically', () => {
    assert.equal(outageAgentCount(100, 0.1), 10);
    assert.equal(outageAgentCount(10, 0), 0);
    assert.equal(outageAgentCount(10, 1), 10);
    assert.equal(outageAgentCount(3, 5), 3);
  });
  it('is true only inside the window and only for an agent that has one', () => {
    const s = { outageStartSeconds: 20, outageSeconds: 30 };
    assert.equal(inOutage(19_999, s, true), false);
    assert.equal(inOutage(20_000, s, true), true);
    assert.equal(inOutage(49_999, s, true), true);
    assert.equal(inOutage(50_000, s, true), false);
    assert.equal(inOutage(30_000, s, false), false);
    assert.equal(inOutage(30_000, { ...s, outageSeconds: 0 }, true), false);
  });
});

describe('transient failures', () => {
  it('are counted apart and never make the verdict unclean, while an unmarked error does', () => {
    const settings = parseSettings(['--tolerate-transient'], env);
    assert.equal(settings.tolerateTransient, true);
    const c = createCounters();
    recordResult(c, 'metrics', {
      status: 0,
      ms: 5,
      error: 'refused',
      transient: true,
    });
    recordResult(c, 'metrics', { status: 503, ms: 5, transient: true });
    recordResult(c, 'metrics', { status: 200, ms: 5 });
    const clean = buildReport(c, { elapsedSeconds: 10, settings });
    assert.equal(clean.endpoints.metrics.transient, 2);
    assert.equal(clean.verdict, 'clean');
    recordResult(c, 'metrics', { status: 0, ms: 5, error: 'refused' });
    assert.equal(
      buildReport(c, { elapsedSeconds: 10, settings }).verdict,
      'unexpected failures',
    );
  });
});

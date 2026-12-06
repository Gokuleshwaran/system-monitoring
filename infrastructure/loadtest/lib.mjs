// The pure parts of the agent simulator (E11-3): settings, a seeded random source, counters and the report. No network,
// no clock, so each is a unit test. `simulate.mjs` is the part that talks to a server.

/** mulberry32: a seeded random source (test data only). */
export function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The p-th percentile (0 to 100, nearest rank) of a list of numbers; null for an empty list. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const DEFAULTS = {
  agents: 10,
  seconds: 60,
  seed: 1,
  // The API throttles enrollment per source at 10 a minute and 100 an hour (decision R); stay under it by default.
  enrollPerSecond: 0.15,
  duplicateRate: 0,
  reorderRate: 0,
  badBatchRate: 0,
  outageAgentShare: 0,
  outageStartSeconds: 20,
  outageSeconds: 30,
  revokeAtEnd: false,
  tolerateTransient: false,
};

const NUMBER_FLAGS = {
  '--agents': ['agents', 1, 762, true],
  '--seconds': ['seconds', 10, 7 * 24 * 3600, true],
  '--seed': ['seed', 0, 4294967295, true],
  '--enroll-per-second': ['enrollPerSecond', 0.01, 100, false],
  '--duplicate-rate': ['duplicateRate', 0, 1, false],
  '--reorder-rate': ['reorderRate', 0, 1, false],
  '--bad-batch-rate': ['badBatchRate', 0, 1, false],
  '--outage-agent-share': ['outageAgentShare', 0, 1, false],
  '--outage-start-seconds': ['outageStartSeconds', 0, 7 * 24 * 3600, true],
  '--outage-seconds': ['outageSeconds', 0, 3600, true],
};

/** Settings from the command line and the environment. Throws an Error with a readable message on a bad value. */
export function parseSettings(argv, env) {
  const settings = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--tolerate-transient') {
      settings.tolerateTransient = true;
      continue;
    }
    if (flag === '--revoke-at-end') {
      settings.revokeAtEnd = true;
      continue;
    }
    if (flag === '--state-file') {
      settings.stateFile = argv[(i += 1)];
      if (!settings.stateFile)
        throw new Error('--state-file needs a file name');
      continue;
    }
    if (flag === '--report') {
      settings.reportFile = argv[(i += 1)];
      if (!settings.reportFile) throw new Error('--report needs a file name');
      continue;
    }
    const spec = NUMBER_FLAGS[flag];
    if (!spec) throw new Error(`unknown option ${flag}`);
    const [key, min, max, integer] = spec;
    const value = Number(argv[(i += 1)]);
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integer && !Number.isInteger(value))
    ) {
      throw new Error(
        `${flag} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`,
      );
    }
    settings[key] = value;
  }
  const need = (name) => {
    const v = env[name];
    if (v === undefined || v === '') throw new Error(`${name} is not set`);
    return v;
  };
  const baseUrl = need('SIM_BASE_URL');
  if (!/^https?:\/\//.test(baseUrl))
    throw new Error('SIM_BASE_URL must start with http:// or https://');
  if (/production|prod\b/i.test(baseUrl)) {
    throw new Error(
      'SIM_BASE_URL looks like production: load tests never run against production',
    );
  }
  return {
    ...settings,
    baseUrl,
    jwtSecret: need('SIM_JWT_SECRET'),
    supabaseUrl: need('SIM_SUPABASE_URL'),
    adminUserId: need('SIM_ADMIN_USER_ID'),
    caFile: env['SIM_CA_FILE'] || undefined,
  };
}

export const KINDS = [
  'enroll',
  'heartbeat',
  'metrics',
  'top',
  'inventory',
  'revoke',
];

export function createCounters() {
  const kinds = {};
  for (const kind of KINDS) {
    kinds[kind] = {
      sent: 0,
      ok: 0,
      expectedRejected: 0,
      rejected: {},
      errors: 0,
      transient: 0,
      alreadyAccepted: 0,
      latencies: [],
    };
  }
  return {
    kinds,
    samples: {
      sent: { fast: 0, slow: 0, devices: 0, snapshots: 0 },
      accepted: { fast: 0, slow: 0, devices: 0, snapshots: 0 },
      duplicateSamples: 0,
    },
    injected: {
      duplicates: 0,
      reordered: 0,
      badBatches: 0,
      outageAgents: 0,
      outageBatches: 0,
    },
  };
}

/**
 * Records one request. `expected` marks a rejection the simulator caused on purpose (a bad batch): it is counted apart
 * so it can never hide a real rejection.
 */
export function recordResult(
  counters,
  kind,
  {
    status,
    ms,
    error,
    expected = false,
    transient = false,
    alreadyAccepted = false,
  },
) {
  const k = counters.kinds[kind];
  k.sent += 1;
  if (ms !== undefined) k.latencies.push(ms);
  if (transient) {
    k.transient += 1;
  } else if (error) {
    k.errors += 1;
  } else if (status >= 200 && status < 300) {
    k.ok += 1;
    if (alreadyAccepted) k.alreadyAccepted += 1;
  } else if (expected) {
    k.expectedRejected += 1;
  } else {
    k.rejected[status] = (k.rejected[status] ?? 0) + 1;
  }
}

/** The report: counts per endpoint with latency percentiles, the sample totals, and the verdict. */
export function buildReport(counters, { elapsedSeconds, settings }) {
  const endpoints = {};
  let unexpected = 0;
  for (const kind of KINDS) {
    const k = counters.kinds[kind];
    if (k.sent === 0) continue;
    const rejected = Object.values(k.rejected).reduce((a, b) => a + b, 0);
    unexpected += rejected + k.errors;
    endpoints[kind] = {
      sent: k.sent,
      ok: k.ok,
      already_accepted: k.alreadyAccepted,
      expected_rejected: k.expectedRejected,
      rejected: k.rejected,
      errors: k.errors,
      transient: k.transient,
      latency_ms: {
        p50: percentile(k.latencies, 50),
        p95: percentile(k.latencies, 95),
        p99: percentile(k.latencies, 99),
        max: percentile(k.latencies, 100),
      },
    };
  }
  const requests = Object.values(counters.kinds).reduce(
    (a, k) => a + k.sent,
    0,
  );
  return {
    settings: {
      agents: settings.agents,
      seconds: settings.seconds,
      seed: settings.seed,
      duplicateRate: settings.duplicateRate,
      reorderRate: settings.reorderRate,
      badBatchRate: settings.badBatchRate,
      outageAgentShare: settings.outageAgentShare,
      tolerateTransient: settings.tolerateTransient,
    },
    elapsed_seconds: Math.round(elapsedSeconds * 10) / 10,
    requests,
    requests_per_second:
      elapsedSeconds > 0
        ? Math.round((requests / elapsedSeconds) * 10) / 10
        : 0,
    endpoints,
    samples: counters.samples,
    injected: counters.injected,
    unexpected_failures: unexpected,
    verdict: unexpected === 0 ? 'clean' : 'unexpected failures',
  };
}

export function formatReport(report) {
  const lines = [
    `Simulated ${report.settings.agents} agents for ${report.elapsed_seconds} s: ${report.requests} requests (${report.requests_per_second}/s)`,
  ];
  for (const [kind, e] of Object.entries(report.endpoints)) {
    const rej =
      Object.entries(e.rejected)
        .map(([s, n]) => `${s}x${n}`)
        .join(' ') || '0';
    lines.push(
      `  ${kind.padEnd(9)} sent ${e.sent}  ok ${e.ok}  already ${e.already_accepted}  expected-reject ${e.expected_rejected}  rejected ${rej}  errors ${e.errors}  transient ${e.transient}  p50 ${e.latency_ms.p50}  p95 ${e.latency_ms.p95}  p99 ${e.latency_ms.p99} ms`,
    );
  }
  const s = report.samples;
  lines.push(
    `  samples sent fast ${s.sent.fast} slow ${s.sent.slow} devices ${s.sent.devices} top ${s.sent.snapshots}; accepted fast ${s.accepted.fast} slow ${s.accepted.slow} devices ${s.accepted.devices} top ${s.accepted.snapshots}; duplicate samples ${s.duplicateSamples}`,
  );
  lines.push(`  injected ${JSON.stringify(report.injected)}`);
  lines.push(
    `Verdict: ${report.verdict} (${report.unexpected_failures} unexpected failures)`,
  );
  return lines.join('\n');
}

/** Which agents have an outage: the first ones by index, `share` of the fleet (deterministic, so a run is repeatable). */
export function outageAgentCount(agents, share) {
  return Math.min(agents, Math.round(agents * share));
}

/** True while elapsed time is inside the outage window of an agent that has one. */
export function inOutage(elapsedMs, settings, hasOutage) {
  if (!hasOutage || settings.outageSeconds === 0) return false;
  const from = settings.outageStartSeconds * 1000;
  return elapsedMs >= from && elapsedMs < from + settings.outageSeconds * 1000;
}

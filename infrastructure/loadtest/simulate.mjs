// The agent simulator and load generator (E11-3, decision X). Runs N simulated agents against a stack: it issues an
// enrollment token per agent as an administrator, enrolls each, then sends heartbeats (15 s), metric batches (5 s,
// fast 2 s / slow 5 s / devices 30 s samples), top processes (5 s) and process inventories (30 s), with optional
// failure injection: duplicate batches, out-of-order batches, outages followed by a backlog (original timestamps), and
// deliberately invalid batches. It counts what it sent, what was acknowledged and what was rejected, so the numbers
// can be compared with the server's database (see docs/testing/load-and-soak.md).
//
// Every body is built by @smd/test-data and checked against the real contract schema before it is sent. Needs the
// packages built (`pnpm build:packages`). Never aim it at production; the stack and its database are the caller's.
//
// Settings (environment): SIM_BASE_URL, SIM_JWT_SECRET, SIM_SUPABASE_URL, SIM_ADMIN_USER_ID, SIM_CA_FILE (optional).
// Options: --agents --seconds --seed --enroll-per-second --duplicate-rate --reorder-rate --bad-batch-rate
// --state-file --outage-agent-share --outage-start-seconds --outage-seconds --tolerate-transient --revoke-at-end --report <file>
// "sent" in the report counts samples generated; a sample is accepted only when the server acknowledged its batch.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { mintToken } from '../scripts/smoke-test.mjs';
import {
  buildReport,
  createCounters,
  createRandom,
  formatReport,
  inOutage,
  outageAgentCount,
  parseSettings,
  recordResult,
} from './lib.mjs';

const contracts = await import('../../packages/api-contracts/dist/index.js');
const data = await import('../../packages/test-data/dist/index.js');

const BATCH_MS = 5000;

/** A failure that a real agent would retry later: no answer, a server error, or a rate limit. */
const isTransient = (res) =>
  res.error !== undefined ||
  res.status === 0 ||
  res.status >= 500 ||
  res.status === 429;

function makeClient(settings) {
  const ca = settings.caFile ? readFileSync(settings.caFile) : undefined;
  const isHttps = settings.baseUrl.startsWith('https://');
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: 512, ca })
    : new http.Agent({ keepAlive: true, maxSockets: 512 });
  const lib = isHttps ? https : http;
  return function call(method, path, { headers = {}, body } = {}) {
    return new Promise((resolve) => {
      const started = performance.now();
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = lib.request(
        new URL(path, settings.baseUrl),
        {
          method,
          agent,
          timeout: 20_000,
          headers: {
            accept: 'application/json',
            ...headers,
            ...(payload
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let json;
            try {
              json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              json = undefined;
            }
            resolve({
              status: res.statusCode ?? 0,
              json,
              ms: Math.round(performance.now() - started),
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', (error) =>
        resolve({
          status: 0,
          error: error.message,
          ms: Math.round(performance.now() - started),
        }),
      );
      if (payload) req.write(payload);
      req.end();
    });
  };
}

function parse(schema, value, what) {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new Error(
      `the simulator built an invalid ${what}: ${JSON.stringify(result.error.issues.slice(0, 2))}`,
    );
  return result.data;
}

/** Calls until the answer is not a throttle (429): waits a minute, like an operator would, up to five times. */
async function withThrottleRetry(attempt, record) {
  for (let i = 0; ; i += 1) {
    const res = await attempt();
    record?.(res);
    if (res.status !== 429 || i >= 5) return res;
    await sleep(60_000);
  }
}

export async function simulate(settings, log = () => {}) {
  const call = makeClient(settings);
  const counters = createCounters();
  const machines = data.generateMachines({
    count: settings.agents,
    seed: settings.seed,
  });
  const outageAgents = outageAgentCount(
    settings.agents,
    settings.outageAgentShare,
  );
  counters.injected.outageAgents = outageAgents;
  const admin = () => ({
    authorization: `Bearer ${mintToken({ secret: settings.jwtSecret, supabaseUrl: settings.supabaseUrl, userId: settings.adminUserId })}`,
  });

  // 1. Enrollment, paced under the API's per-source throttle. Agents saved in a state file by an earlier run are reused
  // (their credentials are test credentials of the test stack; the file is private to the user); a database reset
  // makes them invalid, so delete the file after a reset.
  const saved = new Map();
  if (settings.stateFile && existsSync(settings.stateFile)) {
    for (const entry of JSON.parse(readFileSync(settings.stateFile, 'utf8')))
      saved.set(entry.ip, entry);
  }
  const agents = [];
  for (const machine of machines) {
    const previous = saved.get(machine.ip);
    if (previous) {
      agents.push({
        machine,
        agentId: previous.agentId,
        credential: previous.credential,
        configVersion: previous.configVersion,
      });
      continue;
    }
    const cidr = machine.ip.split('.').slice(0, 3).join('.') + '.0/24';
    const issued = await withThrottleRetry(() =>
      call('POST', '/api/v1/admin/enrollment-tokens', {
        headers: admin(),
        body: {
          expires_in_hours: 1,
          label: machine.hostname,
          bound_cidr: cidr,
        },
      }),
    );
    const token = issued.json?.token;
    if (issued.status !== 201 || typeof token !== 'string') {
      throw new Error(
        `cannot issue an enrollment token for ${machine.hostname}: status ${issued.status} ${issued.error ?? ''}`,
      );
    }
    const body = parse(
      contracts.enrollRequestSchema,
      { enrollment_token: token, ...data.enrollFields(machine) },
      'enroll body',
    );
    const enrolled = await withThrottleRetry(
      () => call('POST', '/api/v1/agent/enroll', { body }),
      (res) =>
        recordResult(counters, 'enroll', {
          status: res.status,
          ms: res.ms,
          error: res.error,
          transient: res.status === 429,
        }),
    );
    if (enrolled.status !== 201)
      throw new Error(
        `${machine.hostname} did not enroll: status ${enrolled.status} ${enrolled.error ?? ''}`,
      );
    agents.push({
      machine,
      agentId: enrolled.json.agent_id,
      credential: enrolled.json.credential,
      configVersion: enrolled.json.config_version,
    });
    if (settings.stateFile) {
      writeFileSync(
        settings.stateFile,
        JSON.stringify(
          agents.map((a) => ({
            ip: a.machine.ip,
            agentId: a.agentId,
            credential: a.credential,
            configVersion: a.configVersion,
          })),
        ),
        { mode: 0o600 },
      );
    }
    await sleep(1000 / settings.enrollPerSecond);
  }
  log(`${agents.length} agents enrolled`);

  // 2. Run.
  const startMs = Math.ceil(Date.now() / BATCH_MS) * BATCH_MS + BATCH_MS;
  const endMs = startMs + settings.seconds * 1000;
  await Promise.all(agents.map((a, i) => runAgent(a, i)));

  async function runAgent(agent, index) {
    const rng = createRandom(agent.machine.seed);
    const model = data.createMetricModel(agent.machine);
    const hasOutage = index < outageAgents;
    const auth = {
      authorization: `Bearer ${agent.credential}`,
      'x-agent-id': agent.agentId,
    };
    const queue = [];
    let held = null;
    const send = async (kind, path, body, { expected = false } = {}) => {
      const res = await call('POST', path, { headers: auth, body });
      recordResult(counters, kind, {
        status: res.status,
        ms: res.ms,
        error: res.error,
        expected,
        transient: settings.tolerateTransient && isTransient(res),
        alreadyAccepted: res.json?.already_accepted === true,
      });
      if (res.status >= 200 && res.status < 300 && res.json) {
        if (res.json.already_accepted === true) {
          // A repeat of a batch already counted: the acknowledgement repeats the first counts.
        } else if (kind === 'metrics') {
          counters.samples.accepted.fast += res.json.accepted?.fast ?? 0;
          counters.samples.accepted.slow += res.json.accepted?.slow ?? 0;
          counters.samples.accepted.devices += res.json.accepted?.devices ?? 0;
          counters.samples.duplicateSamples += res.json.duplicate_samples ?? 0;
        } else if (kind === 'top') {
          counters.samples.accepted.snapshots += res.json.accepted ?? 0;
        }
      }
      return res;
    };
    // Sends the queue in order, like the real agent: an item that meets a transient failure stays queued and is
    // retried on the next tick; nothing behind it is sent before it. Returns true when the queue is empty.
    const drain = async () => {
      while (queue.length > 0) {
        const item = queue[0];
        if (!item.metricsDone) {
          const res = await send(
            'metrics',
            '/api/v1/agent/metrics',
            item.batch,
          );
          if (isTransient(res)) return false;
          item.metricsDone = true;
          if (res.status < 300 && rng() < settings.duplicateRate) {
            counters.injected.duplicates += 1;
            await send('metrics', '/api/v1/agent/metrics', item.batch);
          }
        }
        if (!item.topDone) {
          const res = await send(
            'top',
            '/api/v1/agent/processes/top',
            item.top,
          );
          if (isTransient(res)) return false;
          item.topDone = true;
        }
        queue.shift();
      }
      return true;
    };
    for (let k = 0; ; k += 1) {
      const windowStart = startMs + k * BATCH_MS;
      const windowEnd = windowStart + BATCH_MS;
      if (windowEnd > endMs) break;
      const wait = windowEnd + Math.floor(rng() * 400) - Date.now();
      if (wait > 0) await sleep(wait);
      const batch = parse(
        contracts.metricsBatchSchema,
        data.buildMetricsBatch(agent.machine, model, {
          fromMs: windowStart,
          seconds: BATCH_MS / 1000,
          batchId: randomUUID(),
          sentAtMs: Date.now(),
        }),
        'metrics batch',
      );
      const top = parse(
        contracts.topProcessesRequestSchema,
        {
          batch_id: randomUUID(),
          sent_at: new Date().toISOString(),
          reported_ip: agent.machine.ip,
          snapshots: [data.topSnapshot(agent.machine, windowEnd - 1000)],
        },
        'top processes request',
      );
      const sizes = {
        fast: batch.fast.length,
        slow: batch.slow.length,
        devices: batch.devices.length,
        snapshots: 1,
      };
      queue.push({ batch, top, sizes, metricsDone: false, topDone: false });
      counters.samples.sent.fast += sizes.fast;
      counters.samples.sent.slow += sizes.slow;
      counters.samples.sent.devices += sizes.devices;
      counters.samples.sent.snapshots += sizes.snapshots;
      const elapsed = Date.now() - startMs;
      if (inOutage(elapsed, settings, hasOutage)) {
        counters.injected.outageBatches += 1;
        continue;
      }
      // Heartbeat every third window (15 s), inventory every sixth (30 s).
      if (k % 3 === 0) {
        const hb = parse(
          contracts.heartbeatRequestSchema,
          {
            reported_ip: agent.machine.ip,
            agent_version: '0.0.0-sim',
            uptime_seconds: Math.max(0, Math.floor(elapsed / 1000)),
            sent_at: new Date().toISOString(),
            config_version: agent.configVersion,
            queue: {
              depth_batches: queue.length,
              size_bytes: 0,
              oldest_sample_at: null,
              dropped_samples_total: 0,
            },
            capabilities: {
              gpu_status: agent.machine.gpu ? 'supported' : 'unsupported',
              gpu_vendor: agent.machine.gpu ? 'NVIDIA' : null,
              gpu_count: agent.machine.gpu ? 1 : 0,
              gpu_driver_version: null,
              has_load_average: agent.machine.osFamily === 'linux',
            },
          },
          'heartbeat',
        );
        await send('heartbeat', '/api/v1/agent/heartbeat', hb);
      }
      if (k % 6 === 0) {
        const inv = parse(
          contracts.processInventoryRequestSchema,
          {
            batch_id: randomUUID(),
            sent_at: new Date().toISOString(),
            reported_ip: agent.machine.ip,
            captured_at: new Date(windowEnd - 1000).toISOString(),
            processes: data.processInventory(agent.machine, windowEnd - 1000),
          },
          'process inventory',
        );
        await send('inventory', '/api/v1/agent/processes/inventory', inv);
      }
      // Out of order: hold this window back, send it after the next one.
      if (held === null && rng() < settings.reorderRate && queue.length === 1) {
        held = queue.shift();
        counters.injected.reordered += 1;
        continue;
      }
      if (held !== null) {
        // The current window goes first, the held (older) one after it: out of order on purpose.
        queue.push(held);
        held = null;
      }
      await drain();
      if (rng() < settings.badBatchRate) {
        counters.injected.badBatches += 1;
        const bad = {
          ...batch,
          batch_id: randomUUID(),
          fast: [{ ...batch.fast[0], cpu_pct: 150 }],
        };
        await send('metrics', '/api/v1/agent/metrics', bad, { expected: true });
      }
    }
    // A final flush: a few more attempts, so a stack that is just coming back has time to take the backlog.
    if (held !== null) queue.push(held);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (await drain()) break;
      await sleep(2000);
    }
  }

  // 3. Optional clean-up: revoke the simulated agents (the machine rows stay; reset the database between runs).
  if (settings.revokeAtEnd) {
    for (const agent of agents) {
      const res = await call(
        'POST',
        `/api/v1/machines/${encodeURIComponent(agent.machine.ip)}/agent/revoke`,
        { headers: admin(), body: {} },
      );
      recordResult(counters, 'revoke', {
        status: res.status,
        ms: res.ms,
        error: res.error,
      });
    }
  }
  return buildReport(counters, {
    elapsedSeconds: (Date.now() - (startMs - BATCH_MS)) / 1000,
    settings,
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let settings;
  try {
    settings = parseSettings(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`simulate: ${error.message}\n`);
    process.exit(2);
  }
  try {
    const report = await simulate(settings, (m) =>
      process.stdout.write(`[sim] ${m}\n`),
    );
    if (settings.reportFile)
      writeFileSync(
        settings.reportFile,
        `${JSON.stringify(report, null, 2)}\n`,
      );
    process.stdout.write(`${formatReport(report)}\n`);
    process.exit(report.unexpected_failures === 0 ? 0 : 1);
  } catch (error) {
    process.stderr.write(`simulate failed: ${error.message}\n`);
    process.exit(1);
  }
}

// Load measurement for A3 (E7-6): simulated agents send a metric batch every 5 s (three 2 s CPU/RAM samples and one
// 5 s slow sample, plus a disk and NIC sample every sixth batch) against the composed API and a real database; the
// test reports the latency percentiles and checks that every sample was stored exactly once. It is a
// measurement of API plus database over loopback (no TLS, no reverse proxy, a laptop database), so its numbers are
// a lower bound; the target (p95 under 200 ms at 100 agents, 15 s interval, 5 minutes) is confirmed in E11 on a
// production-like setup. Defaults are the AC (100 agents, 300 s); shorten with LOAD_AGENTS and LOAD_SECONDS.
import { metricsAckSchema } from '@smd/api-contracts';
import { createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { compose } from '../compose.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import { CREDENTIAL_PREFIX, generateSecret } from '../security/secrets.js';
import { freshNet } from '../testing/networks.js';
import { generousLimits, noSecurityAudit } from '../testing/security.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';

const url = process.env['DATABASE_URL'];
if (url === undefined) throw new Error('DATABASE_URL is not set.');
const AGENTS = Number(process.env['LOAD_AGENTS'] ?? 100);
const SECONDS = Number(process.env['LOAD_SECONDS'] ?? 300);
const INTERVAL_MS = 5_000;

let db: Database;
let owner: pg.Pool;
let app: TestApp;

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 10 }));
  owner = new pg.Pool({
    connectionString:
      process.env['DATABASE_OWNER_URL'] ??
      'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    max: 2,
  });
  const { publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  const repositories = createRepositories(db);
  app = await startTestApp({
    ...compose({
      repositories,
      verifier: createTokenVerifier({
        issuer: issuerFor('https://abcdefgh.supabase.co'),
        keys: { kind: 'resolver', getKey: createLocalJWKSet({ keys: [jwk] }) },
      }),
      limits: generousLimits(),
      audit: noSecurityAudit,
      isReady: () => db.ping(),
    }),
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
  await owner.end();
});

const percentile = (sorted: number[], p: number) =>
  sorted[
    Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  ] ?? 0;

it(
  `${AGENTS} agents send a metric batch every 5 s for ${SECONDS} s`,
  async () => {
    // Agents are seeded as the table owner (the API cannot create them without an enrollment token each).
    const net = await freshNet(owner);
    const agents: Array<{ id: string; ip: string; credential: string }> = [];
    for (let i = 0; i < AGENTS; i += 1) {
      // One /24 holds 250 agents; a second network is used beyond that.
      const ip = `${net}.${(i % 250) + 1}`;
      const secret = generateSecret(CREDENTIAL_PREFIX);
      await owner.query(
        'insert into app.machines (ip_address, os_family) values ($1::inet, $2) on conflict do nothing',
        [ip, 'linux'],
      );
      const { rows } = await owner.query<{ agent_id: string }>(
        'insert into app.agents (credential_hash, bound_cidr) values ($1, $2::cidr) returning agent_id',
        [secret.hash, `${net}.0/24`],
      );
      const id = rows[0]?.agent_id ?? '';
      await owner.query(
        `insert into app.agent_ip_history (agent_id, machine_ip, reason) values ($1, $2::inet, 'enrollment')`,
        [id, ip],
      );
      agents.push({ id, ip, credential: secret.secret });
    }

    const latencies: number[] = [];
    let failures = 0;
    const endAt = Date.now() + SECONDS * 1000;
    const sent = new Map<string, number>();

    async function one(
      agent: (typeof agents)[number],
      round: number,
    ): Promise<void> {
      const at = Date.now();
      const fast = [4000, 2000, 0].map((back) => ({
        sample_time: new Date(at - back).toISOString(),
        cpu_pct: 20,
        mem_used_bytes: 1000,
        mem_total_bytes: 4000,
      }));
      const devices =
        round % 6 === 0
          ? [
              {
                sample_time: new Date(at).toISOString(),
                kind: 'disk',
                device: '/',
                used_bytes: 5,
                total_bytes: 10,
              },
              {
                sample_time: new Date(at).toISOString(),
                kind: 'nic',
                device: 'eth0',
                rx_bps: 1,
                tx_bps: 2,
              },
            ]
          : [];
      const started = performance.now();
      const response = await fetch(`${app.url}/api/v1/agent/metrics`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Agent-Id': agent.id,
          Authorization: `Bearer ${agent.credential}`,
        },
        body: JSON.stringify({
          batch_id: crypto.randomUUID(),
          sent_at: new Date().toISOString(),
          reported_ip: agent.ip,
          fast,
          slow: [{ sample_time: new Date(at).toISOString(), net_rx_bps: 5 }],
          devices,
        }),
      });
      const body = await response.json();
      latencies.push(performance.now() - started);
      if (response.status !== 200) failures += 1;
      else {
        const ack = metricsAckSchema.parse(body);
        sent.set(
          agent.ip,
          (sent.get(agent.ip) ?? 0) + ack.accepted.fast + ack.accepted.slow,
        );
      }
    }

    // Each agent starts at a random offset inside the first interval, as real agents do, then repeats.
    await Promise.all(
      agents.map(async (agent) => {
        await new Promise((r) => setTimeout(r, Math.random() * INTERVAL_MS));
        let round = 0;
        while (Date.now() < endAt) {
          const tick = Date.now();
          await one(agent, round);
          round += 1;
          await new Promise((r) =>
            setTimeout(r, Math.max(0, INTERVAL_MS - (Date.now() - tick))),
          );
        }
      }),
    );

    const sorted = [...latencies].sort((a, b) => a - b);
    const report = {
      agents: AGENTS,
      seconds: SECONDS,
      requests: sorted.length,
      failures,
      p50_ms: Math.round(percentile(sorted, 50)),
      p95_ms: Math.round(percentile(sorted, 95)),
      p99_ms: Math.round(percentile(sorted, 99)),
      max_ms: Math.round(sorted[sorted.length - 1] ?? 0),
    };
    process.stderr.write(`METRICS LOAD ${JSON.stringify(report)}
`);

    // Every acknowledged sample is stored exactly once (fast samples of one agent never share a time here).
    const { rows } = await owner.query<{ n: number }>(
      `select (select count(*) from app.metric_samples_fast where machine_ip = any($1::inet[]))::int
            + (select count(*) from app.metric_samples_slow where machine_ip = any($1::inet[]))::int as n`,
      [agents.map((a) => a.ip)],
    );
    const acknowledged = [...sent.values()].reduce((a, b) => a + b, 0);
    expect(rows[0]?.n).toBe(acknowledged);
    expect(failures).toBe(0);
    expect(report.p95_ms, 'target to confirm: under 200 ms').toBeLessThan(200);
  },
  20 * 60_000,
);

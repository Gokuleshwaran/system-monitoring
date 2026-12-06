// End-to-end smoke test of a running stack (E10-11). It proves the whole path works, over HTTPS, the way a deployment
// would be used:
//
//   1. the API answers its readiness check (the database is reachable)
//   2. an administrator (a signed test token) issues an enrollment token
//   3. a REAL agent enrolls with it, then runs and sends a heartbeat and metric batches
//   4. the machine is listed by the API and its latest metrics are readable
//   5. the alert rules request succeeds
//
// It fails loudly: the first broken step stops it with a message that names the step. It cleans up the temporary
// agent state it made. The stack and the database are the caller's (the CI job `smoke` brings them up and tears them
// down); this script touches nothing but the API and its own temporary directory.
//
// Settings (environment): SMOKE_BASE_URL (https://...), SMOKE_CA_FILE (PEM of the proxy's authority, optional),
// SMOKE_JWT_SECRET (the secret the API verifies test tokens with), SMOKE_SUPABASE_URL (the API's SUPABASE_URL),
// SMOKE_ADMIN_USER_ID (a user id whose profile is an admin), SMOKE_AGENT_DIR (the built apps/agent, default
// apps/agent), SMOKE_RUN_SECONDS (how long the agent runs, default 40).
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const env = process.env;
const need = (name) => {
  const value = env[name];
  if (value === undefined || value === '') fail('setup', `${name} is not set`);
  return value;
};

export function fail(step, message) {
  process.stderr.write(`SMOKE TEST FAILED at "${step}": ${message}\n`);
  process.exit(1);
}

/** A signed test token, accepted by an API configured with the same secret. HS256, like a legacy Supabase project. */
export function mintToken({ secret, supabaseUrl, userId, now = Date.now() }) {
  const b64 = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({
    sub: userId,
    aud: 'authenticated',
    role: 'authenticated',
    iss: `${supabaseUrl.replace(/\/+$/, '')}/auth/v1`,
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + 600,
  });
  const signature = createHmac('sha256', secret)
    .update(`${head}.${body}`)
    .digest('base64url');
  return `${head}.${body}.${signature}`;
}

function call(base, ca, method, path, { token, body } = {}) {
  return new Promise((resolveCall, reject) => {
    const url = new URL(path, base);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      url,
      {
        method,
        ca,
        timeout: 15_000,
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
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
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolveCall({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function runAgent(agentDir, args, agentEnv, input) {
  return spawnSync(
    process.execPath,
    [join(agentDir, 'dist', 'index.js'), ...args],
    {
      env: { ...process.env, ...agentEnv },
      encoding: 'utf8',
      input,
      timeout: 120_000,
    },
  );
}

async function main() {
  const base = need('SMOKE_BASE_URL');
  const secret = need('SMOKE_JWT_SECRET');
  const supabaseUrl = need('SMOKE_SUPABASE_URL');
  const userId = need('SMOKE_ADMIN_USER_ID');
  const caFile = env['SMOKE_CA_FILE'];
  const ca = caFile ? readFileSync(caFile) : undefined;
  const agentDir = resolve(env['SMOKE_AGENT_DIR'] ?? 'apps/agent');
  const runSeconds = Number(env['SMOKE_RUN_SECONDS'] ?? '40');
  const work = mkdtempSync(join(tmpdir(), 'smd-smoke-'));
  const log = (message) => process.stdout.write(`[smoke] ${message}\n`);

  try {
    // 1. Readiness.
    log('waiting for the API to be ready');
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      try {
        ready = (await call(base, ca, 'GET', '/api/v1/ready')).status === 200;
      } catch {
        ready = false;
      }
      if (!ready) await sleep(2000);
    }
    if (!ready)
      fail(
        'readiness',
        'the API did not become ready (is the database reachable?)',
      );
    const health = await call(base, ca, 'GET', '/api/v1/health');
    if (health.status !== 200)
      fail('health', `GET /api/v1/health answered ${health.status}`);

    // 2. An administrator issues an enrollment token for this machine's network.
    const token = mintToken({ secret, supabaseUrl, userId });
    const agentEnv = {
      API_BASE_URL: base,
      ...(caFile ? { AGENT_CA_FILE: resolve(caFile) } : {}),
      AGENT_CREDENTIAL_DIR: join(work, 'credentials'),
      AGENT_QUEUE_DIR: join(work, 'queue'),
      LOG_LEVEL: 'info',
    };
    const diagnostics = runAgent(agentDir, ['diagnostics'], agentEnv);
    if (diagnostics.status !== 0)
      fail('agent diagnostics', diagnostics.stderr.slice(-400));
    const ip = JSON.parse(diagnostics.stdout)?.primary_ipv4?.ipv4;
    if (typeof ip !== 'string')
      fail(
        'agent diagnostics',
        'the agent did not detect a primary IPv4 address',
      );
    log(`this machine reports ${ip}`);
    const issued = await call(
      base,
      ca,
      'POST',
      '/api/v1/admin/enrollment-tokens',
      {
        token,
        body: {
          bound_cidr: `${ip}/32`,
          label: `smoke ${randomUUID().slice(0, 8)}`,
          expires_in_hours: 1,
        },
      },
    );
    if (issued.status !== 201 || typeof issued.json?.token !== 'string') {
      fail(
        'issue enrollment token',
        `answered ${issued.status}: ${issued.text.slice(0, 300)}`,
      );
    }

    // 3. A real agent enrolls (the token travels as a file, never as an argument), then runs.
    const tokenFile = join(work, 'enrollment.token');
    writeFileSync(tokenFile, issued.json.token);
    chmodSync(tokenFile, 0o600);
    const enroll = runAgent(
      agentDir,
      ['enroll', '--token-file', tokenFile],
      agentEnv,
    );
    if (enroll.status !== 0)
      fail('agent enroll', `${enroll.stdout}${enroll.stderr}`.slice(-600));
    log('the agent enrolled');
    const agent = spawn(
      process.execPath,
      [join(agentDir, 'dist', 'index.js')],
      {
        env: { ...process.env, ...agentEnv },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let agentErrors = '';
    agent.stderr.on('data', (chunk) => {
      agentErrors += chunk.toString('utf8');
    });
    log(`the agent runs for ${runSeconds} seconds`);
    await sleep(runSeconds * 1000);
    agent.kill('SIGTERM');
    await new Promise((r) => agent.once('exit', r));

    // 4. The machine is listed and its latest metrics are readable.
    const machines = await call(base, ca, 'GET', '/api/v1/machines?limit=100', {
      token,
    });
    if (machines.status !== 200)
      fail(
        'list machines',
        `answered ${machines.status}: ${machines.text.slice(0, 300)}`,
      );
    if (!machines.text.includes(ip)) {
      fail(
        'list machines',
        `${ip} is not in the list; the agent log ended with:\n${agentErrors.slice(-600)}`,
      );
    }
    const latest = await call(
      base,
      ca,
      'GET',
      `/api/v1/machines/${encodeURIComponent(ip)}/metrics/latest`,
      { token },
    );
    if (
      latest.status !== 200 ||
      typeof latest.json !== 'object' ||
      latest.json === null
    ) {
      fail(
        'latest metrics',
        `answered ${latest.status}: ${latest.text.slice(0, 300)}`,
      );
    }

    // 5. The alert rules.
    const rules = await call(base, ca, 'GET', '/api/v1/alert-rules', { token });
    if (rules.status !== 200 || !rules.text.includes('cpu_high')) {
      fail(
        'alert rules',
        `answered ${rules.status}: ${rules.text.slice(0, 300)}`,
      );
    }

    log(
      'OK: ready, enrolled, the metrics arrived and are readable, the alert rules answer',
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) =>
    fail('unexpected', error instanceof Error ? error.message : String(error)),
  );
}

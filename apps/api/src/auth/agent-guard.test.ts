import { heartbeatContract } from '@smd/api-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineRoute } from '../http/routes.js';
import type { AgentAuthRecord } from '../repositories/agents.js';
import {
  CREDENTIAL_PREFIX,
  digestsEqual,
  generateSecret,
} from '../security/secrets.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { agentGuard } from './agent-guard.js';
import { testSecurity } from '../testing/security.js';

const ACTIVE_ID = 'b1000000-0000-4000-8000-000000000001';
const REVOKED_ID = 'b1000000-0000-4000-8000-000000000002';
const UNKNOWN_ID = 'b1000000-0000-4000-8000-0000000000ff';
const active = generateSecret(CREDENTIAL_PREFIX);
const revoked = generateSecret(CREDENTIAL_PREFIX);

const NO_ROTATION = {
  nextCredentialHash: null,
  nextExpired: false,
  rotationRequested: false,
} as const;

const records = new Map<string, AgentAuthRecord>([
  [
    ACTIVE_ID,
    {
      agentId: ACTIVE_ID,
      credentialHash: active.hash,
      status: 'active',
      boundCidr: '10.0.0.0/24',
      ...NO_ROTATION,
    },
  ],
  [
    REVOKED_ID,
    {
      agentId: REVOKED_ID,
      credentialHash: revoked.hash,
      status: 'revoked',
      boundCidr: '10.0.0.0/24',
      ...NO_ROTATION,
    },
  ],
]);

let lookups = 0;
let comparisons = 0;
let settles = 0;
let failing = false;
let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({
    routes: [
      defineRoute({
        contract: heartbeatContract,
        handler: (req, res) => {
          res.json({
            agent_id: req.agent?.agentId,
            cidr: req.agent?.boundCidr,
            rotate: req.agent?.rotateCredential,
          });
        },
      }),
    ],
    guards: agentGuard({
      ...testSecurity(),
      agents: {
        findAuthRecord: (id) => {
          lookups += 1;
          if (failing) return Promise.reject(new Error('database down'));
          return Promise.resolve(records.get(id) ?? null);
        },
        settlePending: (id, presented) => {
          settles += 1;
          const record = records.get(id);
          if (record === undefined || record.status !== 'active')
            return Promise.resolve('none');
          if (record.credentialHash === presented) {
            if (record.nextCredentialHash !== null && record.nextExpired) {
              records.set(id, { ...record, ...NO_ROTATION });
              return Promise.resolve('expired');
            }
            return Promise.resolve('ok');
          }
          if (record.nextCredentialHash === presented && !record.nextExpired) {
            records.set(id, {
              ...record,
              credentialHash: presented,
              ...NO_ROTATION,
            });
            return Promise.resolve('ok');
          }
          return Promise.resolve('none');
        },
      },
      compare: (a, b) => {
        comparisons += 1;
        return digestsEqual(a, b);
      },
    }),
  });
});

afterAll(async () => {
  await app.close();
});

const call = (headers: Record<string, string>) =>
  fetch(`${app.url}${heartbeatContract.path}`, {
    method: heartbeatContract.method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: '{}',
  });
const good = (id: string, secret: string) => ({
  'X-Agent-Id': id,
  Authorization: `Bearer ${secret}`,
});

describe('agent guard', () => {
  it('lets a correct credential through and attaches the agent', async () => {
    const response = await call(good(ACTIVE_ID, active.secret));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      agent_id: ACTIVE_ID,
      cidr: '10.0.0.0/24',
      rotate: false,
    });
  });

  it('answers 401 credential_missing when a header is absent', async () => {
    const cases: Array<Record<string, string>> = [
      {},
      { 'X-Agent-Id': ACTIVE_ID },
      { Authorization: `Bearer ${active.secret}` },
    ];
    for (const headers of cases) {
      const response = await call(headers);
      expect(response.status).toBe(401);
      expect(((await response.json()) as { code: string }).code).toBe(
        'credential_missing',
      );
    }
  });

  it('answers the same 401 credential_invalid for every kind of wrong credential', async () => {
    const wrongSecret = generateSecret(CREDENTIAL_PREFIX).secret;
    const bodies = new Set<string>();
    for (const headers of [
      good(ACTIVE_ID, wrongSecret), // wrong secret
      good(UNKNOWN_ID, active.secret), // unknown agent
      good(REVOKED_ID, wrongSecret), // wrong secret for a revoked agent
      good('not-a-uuid', active.secret), // malformed id
      good(ACTIVE_ID, 'smdc_short'), // malformed secret
      good(ACTIVE_ID, active.secret.replace('smdc_', 'smdt_')), // wrong prefix
      { 'X-Agent-Id': ACTIVE_ID, Authorization: `Basic ${active.secret}` },
      { 'X-Agent-Id': ACTIVE_ID, Authorization: `Bearer ${active.secret} x` },
    ]) {
      const response = await call(headers);
      expect(response.status).toBe(401);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body['code']).toBe('credential_invalid');
      // Same body whatever the reason, apart from the request id and instance.
      bodies.add(
        JSON.stringify({ ...body, request_id: undefined, instance: undefined }),
      );
    }
    expect(bodies.size).toBe(1);
  });

  it('says credential_revoked only to the correct credential of a revoked agent', async () => {
    const response = await call(good(REVOKED_ID, revoked.secret));
    expect(response.status).toBe(401);
    expect(((await response.json()) as { code: string }).code).toBe(
      'credential_revoked',
    );
  });

  it('refuses a malformed credential before reading the database', async () => {
    lookups = 0;
    await call(good(ACTIVE_ID, 'smdc_short'));
    await call(good('not-a-uuid', active.secret));
    expect(lookups).toBe(0);
  });

  it('does the same work for an unknown agent as for a wrong secret', async () => {
    const wrongSecret = generateSecret(CREDENTIAL_PREFIX).secret;
    comparisons = 0;
    lookups = 0;
    await call(good(UNKNOWN_ID, wrongSecret));
    const unknown = { comparisons, lookups };
    comparisons = 0;
    lookups = 0;
    await call(good(ACTIVE_ID, wrongSecret));
    expect({ comparisons, lookups }).toEqual(unknown);
    expect(unknown).toEqual({ comparisons: 2, lookups: 1 });
  });

  it('reads the record on every request: a revocation applies at once', async () => {
    const id = 'b1000000-0000-4000-8000-0000000000aa';
    const secret = generateSecret(CREDENTIAL_PREFIX);
    records.set(id, {
      agentId: id,
      credentialHash: secret.hash,
      status: 'active',
      boundCidr: null,
      ...NO_ROTATION,
    });
    expect((await call(good(id, secret.secret))).status).toBe(200);
    records.set(id, { ...records.get(id)!, status: 'revoked' });
    const response = await call(good(id, secret.secret));
    expect(((await response.json()) as { code: string }).code).toBe(
      'credential_revoked',
    );
  });

  it('answers 503 when the database fails, never 401', async () => {
    failing = true;
    try {
      const response = await call(good(ACTIVE_ID, active.secret));
      expect(response.status).toBeGreaterThanOrEqual(500);
    } finally {
      failing = false;
    }
  });

  it('never logs the credential or the agent id of a failed attempt', async () => {
    const wrongSecret = generateSecret(CREDENTIAL_PREFIX).secret;
    await call(good(UNKNOWN_ID, wrongSecret));
    await call(good(ACTIVE_ID, active.secret));
    const logs = JSON.stringify(app.lines);
    expect(logs).not.toContain(wrongSecret);
    expect(logs).not.toContain(active.secret);
    expect(logs).not.toContain(active.hash);
    expect(logs).not.toContain(UNKNOWN_ID);
  });

  it('never accepts a dashboard session token or an enrollment token as a credential', async () => {
    const token = `smdt_${'A'.repeat(43)}`;
    expect((await call(good(ACTIVE_ID, token))).status).toBe(401);
    expect(
      (await call({ Authorization: 'Bearer eyJhbGciOiJFUzI1NiJ9.e30.x' }))
        .status,
    ).toBe(401);
  });

  describe('credential rotation', () => {
    const ROT_ID = 'b1000000-0000-4000-8000-0000000000bb';
    const oldSecret = generateSecret(CREDENTIAL_PREFIX);
    const nextSecret = generateSecret(CREDENTIAL_PREFIX);
    const setRecord = (extra: Partial<AgentAuthRecord>) =>
      records.set(ROT_ID, {
        agentId: ROT_ID,
        credentialHash: oldSecret.hash,
        status: 'active',
        boundCidr: '10.0.0.0/24',
        ...NO_ROTATION,
        ...extra,
      });

    it('tells an agent with a requested rotation to rotate, until it has registered one', async () => {
      setRecord({ rotationRequested: true });
      let body = (await (
        await call(good(ROT_ID, oldSecret.secret))
      ).json()) as {
        rotate: boolean;
      };
      expect(body.rotate).toBe(true);
      setRecord({
        rotationRequested: true,
        nextCredentialHash: nextSecret.hash,
      });
      body = (await (await call(good(ROT_ID, oldSecret.secret))).json()) as {
        rotate: boolean;
      };
      expect(body.rotate).toBe(false);
    });

    it('accepts the current and the pending credential, and the first use of the pending one promotes it', async () => {
      setRecord({
        rotationRequested: true,
        nextCredentialHash: nextSecret.hash,
      });
      expect((await call(good(ROT_ID, oldSecret.secret))).status).toBe(200);
      const before = settles;
      expect((await call(good(ROT_ID, nextSecret.secret))).status).toBe(200);
      expect(settles).toBe(before + 1);
      // From that moment the old credential is refused and the new one is the credential.
      const old = await call(good(ROT_ID, oldSecret.secret));
      expect(old.status).toBe(401);
      expect(((await old.json()) as { code: string }).code).toBe(
        'credential_invalid',
      );
      expect((await call(good(ROT_ID, nextSecret.secret))).status).toBe(200);
    });

    it('refuses an expired pending credential, keeps the current one and clears the pending slot', async () => {
      setRecord({
        rotationRequested: true,
        nextCredentialHash: nextSecret.hash,
        nextExpired: true,
      });
      const pending = await call(good(ROT_ID, nextSecret.secret));
      expect(pending.status).toBe(401);
      expect(((await pending.json()) as { code: string }).code).toBe(
        'credential_invalid',
      );
      expect((await call(good(ROT_ID, oldSecret.secret))).status).toBe(200);
      expect(records.get(ROT_ID)?.nextCredentialHash).toBeNull();
    });

    it('never reveals revocation to the pending credential of a revoked agent', async () => {
      setRecord({
        status: 'revoked',
        nextCredentialHash: nextSecret.hash,
      });
      const response = await call(good(ROT_ID, nextSecret.secret));
      expect(((await response.json()) as { code: string }).code).toBe(
        'credential_invalid',
      );
    });
  });
});

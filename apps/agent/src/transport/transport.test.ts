import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import {
  PROBLEM_CONTENT_TYPE,
  createProblem,
  metricsAckSchema,
  problemResponse,
} from '@smd/api-contracts';
import type { ErrorCode } from '@smd/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loopbackTlsIsIntercepted } from '../testing/loopback-tls.js';
import { createSelfSignedCertificate } from '../testing/self-signed-cert.js';
import {
  InvalidCaFileError,
  InvalidServerUrlError,
  SecretString,
  TransportClient,
  UnsafeTlsEnvironmentError,
  assertSafeTlsEnvironment,
  loadTrustedCertificates,
  parseServerUrl,
  staticCredentials,
} from './index.js';
import type { CredentialProvider, TransportOutcome } from './index.js';

const AGENT_ID = '11111111-2222-4333-8444-555555555555';
const SECRET = 'smd_live_SuperSecretCredentialValue_0123456789';
const BATCH_ID = '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11';
const ACK = {
  batch_id: BATCH_ID,
  already_accepted: false,
  accepted: { fast: 1, slow: 0, devices: 0 },
  duplicate_samples: 0,
  server_time: '2026-12-04T10:00:06.000Z',
};

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

type Handler = (
  seen: Seen,
  respond: (
    status: number,
    headers: Record<string, string>,
    body: string,
  ) => void,
) => void;

const cert = createSelfSignedCertificate();
// Security software on a developer machine can re-sign even loopback TLS; the tests that need a real TLS
// handshake then skip (with a warning). CI is clean and always runs them.
const intercepted = await loopbackTlsIsIntercepted();
if (intercepted) {
  console.warn(
    'Loopback TLS is intercepted on this machine: the end-to-end TLS tests are skipped here (they run in CI).',
  );
}
const tlsDescribe = describe.skipIf(intercepted);
let server: https.Server;
let url: string;
let seen: Seen[];
let handler: Handler;
const clients: TransportClient[] = [];

beforeEach(async () => {
  seen = [];
  handler = (_seen, respond) =>
    respond(200, { 'Content-Type': 'application/json' }, JSON.stringify(ACK));
  server = https.createServer(
    { key: cert.keyPem, cert: cert.certPem },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const entry: Seen = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        };
        seen.push(entry);
        handler(entry, (status, headers, body) => {
          res.writeHead(status, headers);
          res.end(body);
        });
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
});

function client(
  options: Partial<ConstructorParameters<typeof TransportClient>[0]> = {},
): TransportClient {
  const created = new TransportClient({
    serverUrl: url,
    credentials: staticCredentials(AGENT_ID, SECRET),
    ca: [cert.certPem],
    agentVersion: '0.0.0-test',
    ...options,
  });
  clients.push(created);
  return created;
}

const post = (c: TransportClient): Promise<TransportOutcome<typeof ACK>> =>
  c.post('/api/v1/agent/metrics', '{"batch_id":"x"}', metricsAckSchema);

function respondProblem(
  code: ErrorCode,
  extra: { retryAfterSeconds?: number } = {},
): Handler {
  return (_seen, respond) => {
    const response = problemResponse(
      createProblem({
        code,
        requestId: 'req-1',
        instance: '/api/v1/agent/metrics',
        ...extra,
      }),
    );
    respond(response.status, response.headers, JSON.stringify(response.body));
  };
}

tlsDescribe(
  'a successful request (AC: request id, credential interface)',
  () => {
    it('sends the credential through the interface, a request id and the body, and returns the validated ack', async () => {
      const outcome = await post(client({ newRequestId: () => 'req-fixed-1' }));
      expect(outcome).toMatchObject({
        kind: 'success',
        status: 200,
        requestId: 'req-fixed-1',
        data: { batch_id: BATCH_ID, already_accepted: false },
      });
      expect(seen).toHaveLength(1);
      const request = seen[0] as Seen;
      expect(request.method).toBe('POST');
      expect(request.url).toBe('/api/v1/agent/metrics');
      expect(request.body).toBe('{"batch_id":"x"}');
      expect(request.headers['authorization']).toBe(`Bearer ${SECRET}`);
      expect(request.headers['x-agent-id']).toBe(AGENT_ID);
      expect(request.headers['x-request-id']).toBe('req-fixed-1');
      expect(request.headers['content-type']).toBe('application/json');
      expect(request.headers['user-agent']).toBe('smd-agent/0.0.0-test');
    });

    it('generates a different request id for every call', async () => {
      const c = client();
      await post(c);
      await post(c);
      const ids = seen.map((entry) => entry.headers['x-request-id']);
      expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(ids[0]).not.toBe(ids[1]);
    });

    it('never puts the credential in an outcome', async () => {
      const outcome = await post(client());
      expect(JSON.stringify(outcome)).not.toContain(SECRET);
      handler = respondProblem('internal_error');
      expect(JSON.stringify(await post(client()))).not.toContain(SECRET);
    });

    it('pauses without a request while the agent has no credential', async () => {
      const none: CredentialProvider = { get: () => null };
      const outcome = await post(client({ credentials: none }));
      expect(outcome).toMatchObject({
        kind: 'paused',
        reason: 'credential_missing',
      });
      expect(seen).toHaveLength(0);
    });
  },
);

tlsDescribe('an anonymous request (enrollment, E6-9)', () => {
  it('sends the body and no credential header at all', async () => {
    const outcome = await client({
      credentials: { get: () => null },
      newRequestId: () => 'req-anon-1',
    }).postAnonymous(
      '/api/v1/agent/enroll',
      '{"enrollment_token":"x"}',
      metricsAckSchema,
    );
    expect(outcome).toMatchObject({ kind: 'success', requestId: 'req-anon-1' });
    const request = seen[0] as Seen;
    expect(request.url).toBe('/api/v1/agent/enroll');
    expect(request.body).toBe('{"enrollment_token":"x"}');
    expect(request.headers['authorization']).toBeUndefined();
    expect(request.headers['x-agent-id']).toBeUndefined();
    expect(request.headers['x-request-id']).toBe('req-anon-1');
  });

  it('classifies a problem answer like any other request', async () => {
    handler = respondProblem('enrollment_token_used');
    const outcome = await client({
      credentials: { get: () => null },
    }).postAnonymous('/api/v1/agent/enroll', '{}', metricsAckSchema);
    expect(outcome.kind).not.toBe('success');
  });
});

tlsDescribe('TLS (AC: certificate validation always on)', () => {
  it('rejects a server whose certificate is not trusted, and sends nothing', async () => {
    const other = createSelfSignedCertificate();
    const outcome = await post(client({ ca: [other.certPem] }));
    expect(outcome).toMatchObject({ kind: 'retry', reason: 'tls' });
    expect(seen).toHaveLength(0);
  });

  it('rejects a certificate that does not match the host name', async () => {
    const wrong = createSelfSignedCertificate({
      dnsNames: ['elsewhere.example'],
      ipAddresses: [[203, 0, 113, 9]],
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server = https.createServer(
      { key: wrong.keyPem, cert: wrong.certPem },
      () => undefined,
    );
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;
    const outcome = await post(
      client({ serverUrl: `https://127.0.0.1:${port}`, ca: [wrong.certPem] }),
    );
    expect(outcome).toMatchObject({ kind: 'retry', reason: 'tls' });
  });

  it('rejects an expired certificate', async () => {
    const expired = createSelfSignedCertificate({ validDays: -2 });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server = https.createServer(
      { key: expired.keyPem, cert: expired.certPem },
      () => undefined,
    );
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;
    const outcome = await post(
      client({ serverUrl: `https://127.0.0.1:${port}`, ca: [expired.certPem] }),
    );
    expect(outcome).toMatchObject({ kind: 'retry', reason: 'tls' });
  });
});

describe('credentials, server URL and environment (no network)', () => {
  it('keeps the secret out of JSON, string conversion and inspect', () => {
    const secret = new SecretString(SECRET);
    expect(JSON.stringify({ secret })).not.toContain(SECRET);
    expect(String(secret)).not.toContain(SECRET);
    expect(`${secret}`).not.toContain(SECRET);
    expect(inspect({ secret })).not.toContain(SECRET);
    expect(secret.reveal()).toBe(SECRET);
  });

  it('refuses to run when the environment switches validation off', () => {
    expect(() =>
      assertSafeTlsEnvironment({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }),
    ).toThrow(UnsafeTlsEnvironmentError);
    expect(() => assertSafeTlsEnvironment({})).not.toThrow();
    expect(() =>
      assertSafeTlsEnvironment({ NODE_TLS_REJECT_UNAUTHORIZED: '1' }),
    ).not.toThrow();
  });

  it('refuses an http URL, credentials, a query, a fragment or a path in the server URL', () => {
    for (const bad of [
      'http://api.example.com',
      'https://user:pw@api.example.com',
      'https://api.example.com/?a=1',
      'https://api.example.com/#x',
      'https://api.example.com/prefix',
      'not a url',
      'ftp://api.example.com',
    ]) {
      expect(() => parseServerUrl(bad), bad).toThrow(InvalidServerUrlError);
      expect(() => client({ serverUrl: bad }), bad).toThrow(
        InvalidServerUrlError,
      );
    }
    expect(parseServerUrl('https://api.example.com:8443').port).toBe('8443');
    expect(parseServerUrl('https://api.example.com').hostname).toBe(
      'api.example.com',
    );
  });
});

describe('trust anchors (decision P)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'smd-ca-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('uses the system store and adds the extra CA file to it', () => {
    const extra = join(dir, 'ca.pem');
    writeFileSync(extra, cert.certPem);
    const trusted = loadTrustedCertificates({
      caFile: extra,
      systemCertificates: () => ['SYSTEM-1', 'SYSTEM-2'],
    });
    expect(trusted.source).toBe('system');
    expect(trusted.certificates).toEqual([
      'SYSTEM-1',
      'SYSTEM-2',
      cert.certPem.trim(),
    ]);
    expect(trusted.extra).toBe(1);
  });

  it('falls back to the bundled roots only when the system store is empty', () => {
    const trusted = loadTrustedCertificates({
      systemCertificates: () => [],
      bundledCertificates: () => ['BUNDLED'],
    });
    expect(trusted).toMatchObject({
      source: 'bundled',
      certificates: ['BUNDLED'],
      extra: 0,
    });
  });

  it('reads the real system store without throwing', () => {
    const trusted = loadTrustedCertificates();
    expect(trusted.certificates.length).toBeGreaterThan(0);
  });

  it('rejects an unreadable file, a file without a certificate and an oversized file, without echoing content', () => {
    const junk = join(dir, 'junk.pem');
    writeFileSync(junk, 'private-looking secret text');
    expect(() =>
      loadTrustedCertificates({
        caFile: junk,
        systemCertificates: () => ['S'],
      }),
    ).toThrow(InvalidCaFileError);
    try {
      loadTrustedCertificates({
        caFile: junk,
        systemCertificates: () => ['S'],
      });
    } catch (error) {
      expect(String(error)).not.toContain('private-looking');
    }
    expect(() =>
      loadTrustedCertificates({
        caFile: join(dir, 'missing.pem'),
        systemCertificates: () => ['S'],
      }),
    ).toThrow(InvalidCaFileError);
    const big = join(dir, 'big.pem');
    writeFileSync(big, 'x'.repeat(1024 * 1024 + 1));
    expect(() =>
      loadTrustedCertificates({ caFile: big, systemCertificates: () => ['S'] }),
    ).toThrow(/larger than 1 MiB/);
  });
});

tlsDescribe(
  'classifying responses (AC: success, retryable, non-retryable via the E3-4 catalog)',
  () => {
    const cases: Array<[ErrorCode, Partial<TransportOutcome<never>>]> = [
      ['validation_failed', { kind: 'rejected', code: 'validation_failed' }],
      ['payload_too_large', { kind: 'rejected', code: 'payload_too_large' }],
      ['empty_batch', { kind: 'rejected', code: 'empty_batch' }],
      ['credential_revoked', { kind: 'revoked' }],
      ['credential_invalid', { kind: 'paused', reason: 'credential_invalid' }],
      ['credential_missing', { kind: 'paused', reason: 'credential_missing' }],
      ['ip_already_claimed', { kind: 'paused', reason: 'ip_already_claimed' }],
      ['agent_ip_mismatch', { kind: 'retry', reason: 'ip_mismatch' }],
      ['internal_error', { kind: 'retry', reason: 'server_error' }],
      ['storage_unavailable', { kind: 'retry', reason: 'server_error' }],
    ];
    it.each(cases)('maps %s', async (code, expected) => {
      handler = respondProblem(code);
      expect(await post(client())).toMatchObject(expected);
    });

    it('honors retry_after_seconds and the Retry-After header on 429 and 503', async () => {
      handler = respondProblem('rate_limited', { retryAfterSeconds: 42 });
      expect(await post(client())).toMatchObject({
        kind: 'retry',
        reason: 'rate_limited',
        retryAfterMs: 42_000,
      });
      handler = (_s, respond) =>
        respond(429, { 'Retry-After': '17' }, '<html>slow down</html>');
      expect(await post(client())).toMatchObject({
        kind: 'retry',
        reason: 'rate_limited',
        retryAfterMs: 17_000,
      });
    });

    it('never drops data on a response it does not recognize', async () => {
      for (const [status, body] of [
        [404, '<html>not found</html>'],
        [400, '<html>bad request from a proxy</html>'],
        [403, ''],
        [502, 'bad gateway'],
        [200, '<html>captive portal</html>'],
        [200, '{"unexpected":true}'],
      ] as const) {
        handler = (_s, respond) =>
          respond(status, { 'Content-Type': 'text/html' }, body);
        const outcome = await post(client());
        expect(outcome.kind, `${status} ${body}`).toBe('retry');
      }
    });

    it('keeps the data on an unknown error code from a newer API', async () => {
      handler = (_s, respond) =>
        respond(
          400,
          { 'Content-Type': PROBLEM_CONTENT_TYPE },
          JSON.stringify({
            type: 'urn:smd:problem:brand_new_code',
            title: 't',
            status: 400,
            detail: 'd',
            instance: '/x',
            code: 'brand_new_code',
            request_id: 'r',
            retryable: false,
          }),
        );
      expect((await post(client())).kind).toBe('retry');
    });

    it('drops only on a validation-class status: a non-retryable 403, 404 or 409 code is kept', async () => {
      for (const code of [
        'forbidden',
        'machine_not_found',
        'enrollment_token_used',
      ] as const) {
        handler = respondProblem(code);
        const outcome = await post(client());
        expect(outcome.kind, code).toBe('retry');
      }
    });

    it('treats a 2xx that does not match the contract as bad_response (the batch is retried, not acknowledged)', async () => {
      handler = (_s, respond) =>
        respond(
          200,
          { 'Content-Type': 'application/json' },
          JSON.stringify({ ...ACK, accepted: 'many' }),
        );
      expect(await post(client())).toMatchObject({
        kind: 'retry',
        reason: 'bad_response',
      });
    });

    it('does not follow redirects and keeps the credential on this server', async () => {
      handler = (_s, respond) =>
        respond(307, { Location: 'https://127.0.0.1:1/elsewhere' }, '');
      expect(await post(client())).toMatchObject({
        kind: 'retry',
        reason: 'redirect',
        status: 307,
      });
      expect(seen).toHaveLength(1);
    });

    it('refuses an oversized response', async () => {
      handler = (_s, respond) =>
        respond(
          200,
          { 'Content-Type': 'application/json' },
          JSON.stringify({ pad: 'x'.repeat(1_100_000) }),
        );
      expect(await post(client())).toMatchObject({
        kind: 'retry',
        reason: 'bad_response',
      });
    });
  },
);

tlsDescribe('timeouts and network failures (AC)', () => {
  it('times out a server that never answers', async () => {
    handler = () => undefined;
    const started = Date.now();
    const outcome = await post(
      client({ requestTimeoutMs: 300, connectTimeoutMs: 300 }),
    );
    expect(outcome).toMatchObject({ kind: 'retry', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('classifies a refused connection as a network failure', async () => {
    const closed = await new Promise<number>((resolve) => {
      const probe = https.createServer();
      probe.listen(0, '127.0.0.1', () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(port));
      });
    });
    const outcome = await post(
      client({ serverUrl: `https://127.0.0.1:${closed}` }),
    );
    expect(outcome).toMatchObject({ kind: 'retry', reason: 'network' });
  });

  it('reuses one connection for consecutive requests (keep-alive)', async () => {
    const c = client();
    const sockets = new Set<unknown>();
    server.on('request', (req) => sockets.add(req.socket));
    await post(c);
    await post(c);
    await post(c);
    expect(sockets.size).toBe(1);
  });
});

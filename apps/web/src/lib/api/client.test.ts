import {
  healthContract,
  issueTokenContract,
  machineDetailContract,
  mockMachineDetail,
} from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import { createApiClient } from './client';
import { ApiProblem } from './problem';

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fn = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return answer();
  };
  return { fn: fn as typeof fetch, seen };
}

const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const problem = (code: string, status: number, extra: object = {}) => ({
  type: `urn:smd:problem:${code}`,
  title: 'Problem',
  status,
  detail: 'Something went wrong',
  instance: '/api/v1/x',
  code,
  request_id: 'req-123',
  retryable: false,
  ...extra,
});

const client = (
  answer: () => Response | Promise<Response>,
  options: Partial<Parameters<typeof createApiClient>[0]> = {},
) => {
  const { fn, seen } = fakeFetch(answer);
  return {
    seen,
    api: createApiClient({
      baseUrl: 'https://api.example.com/',
      fetch: fn,
      ...options,
    }),
  };
};

describe('createApiClient', () => {
  it('calls the contract path with the encoded IP, sends the token, and returns the parsed body', async () => {
    const { api, seen } = client(() => json(200, mockMachineDetail), {
      getToken: () => 'tok-1',
    });
    const result = await api.request(machineDetailContract, {
      params: { ip: '192.0.2.10' },
    });
    expect(result.ip).toBe(mockMachineDetail.ip);
    expect(seen[0]?.url).toBe(
      'https://api.example.com/api/v1/machines/192.0.2.10',
    );
    expect(seen[0]?.init.method).toBe('GET');
    expect(
      (seen[0]?.init.headers as Record<string, string>)['Authorization'],
    ).toBe('Bearer tok-1');
  });

  it('sends no Authorization header without a token, and none to a public endpoint', async () => {
    const withoutToken = client(() => json(200, mockMachineDetail));
    await withoutToken.api.request(machineDetailContract, {
      params: { ip: '192.0.2.10' },
    });
    expect(
      (withoutToken.seen[0]?.init.headers as Record<string, string>)[
        'Authorization'
      ],
    ).toBeUndefined();

    const publicCall = client(() => json(200, { status: 'ok' }), {
      getToken: () => 'tok-1',
    });
    await publicCall.api.request(healthContract);
    expect(
      (publicCall.seen[0]?.init.headers as Record<string, string>)[
        'Authorization'
      ],
    ).toBeUndefined();
  });

  it('sends a JSON body with its content type for a write', async () => {
    const { api, seen } = client(() => json(200, {}), {
      getToken: () => 't',
    });
    await api
      .request(issueTokenContract, { body: { bound_cidr: '10.0.0.0/24' } })
      .catch(() => undefined);
    expect(seen[0]?.init.method).toBe('POST');
    expect(seen[0]?.init.body).toBe(
      JSON.stringify({ bound_cidr: '10.0.0.0/24' }),
    );
    expect(
      (seen[0]?.init.headers as Record<string, string>)['Content-Type'],
    ).toBe('application/json');
  });

  it('turns a problem+json answer into an ApiProblem with the request id and field errors', async () => {
    const { api } = client(() =>
      json(
        400,
        problem('validation_failed', 400, {
          errors: [{ path: 'range', code: 'invalid', message: 'bad range' }],
        }),
      ),
    );
    const error = await api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiProblem);
    const p = error as ApiProblem;
    expect(p.code).toBe('validation_failed');
    expect(p.status).toBe(400);
    expect(p.requestId).toBe('req-123');
    expect(p.retryable).toBe(false);
    expect(p.fieldErrors).toEqual([
      { path: 'range', code: 'invalid', message: 'bad range' },
    ]);
  });

  it('signs out once on session_invalid and not on another 401 or 403', async () => {
    let signedOut = 0;
    const onUnauthorized = () => (signedOut += 1);
    for (const [code, status] of [
      ['session_invalid', 401],
      ['forbidden', 403],
    ] as const) {
      const { api } = client(() => json(status, problem(code, status)), {
        onUnauthorized,
      });
      await api
        .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
        .catch(() => undefined);
    }
    expect(signedOut).toBe(1);
  });

  it('reports a non-problem error answer as unexpected, retryable only for 5xx, with the request id header', async () => {
    const bad = client(
      () =>
        new Response('<html>bad gateway</html>', {
          status: 502,
          headers: { 'X-Request-Id': 'proxy-9' },
        }),
    );
    const error = (await bad.api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error.code).toBe('unexpected_response');
    expect(error.retryable).toBe(true);
    expect(error.requestId).toBe('proxy-9');
    expect(error.message).not.toContain('html');

    const notFound = client(() => new Response('nope', { status: 404 }));
    const error404 = (await notFound.api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error404.retryable).toBe(false);
  });

  it('rejects an answer that does not match its contract, naming field paths but never the data', async () => {
    const { api } = client(() =>
      json(200, { ...mockMachineDetail, ip: 'SECRET-VALUE-123' }),
    );
    const error = (await api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error.code).toBe('invalid_response');
    expect(error.message).toContain('ip');
    expect(error.message).not.toContain('SECRET-VALUE-123');
    expect(error.retryable).toBe(false);
  });

  it('rejects an OK answer that is not JSON', async () => {
    const { api } = client(() => new Response('not json', { status: 200 }));
    const error = (await api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error.code).toBe('invalid_response');
  });

  it('reports an unreachable server as a retryable network_error', async () => {
    const { api } = client(() => {
      throw new TypeError('fetch failed');
    });
    const error = (await api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error.code).toBe('network_error');
    expect(error.status).toBe(0);
    expect(error.retryable).toBe(true);
  });

  it('reports a request that outlives the timeout as timeout', async () => {
    const { fn } = fakeFetch(() => new Response());
    const slow = (async (_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'));
        // Like the real fetch: a signal that is already aborted rejects at once.
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener('abort', abort);
      })) as typeof fetch;
    void fn;
    const api = createApiClient({
      baseUrl: 'https://api.example.com',
      fetch: slow,
      timeoutMs: 20,
    });
    const error = (await api
      .request(machineDetailContract, { params: { ip: '192.0.2.10' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error.code).toBe('timeout');
    expect(error.retryable).toBe(true);
  });

  it('lets a caller abort without turning it into an ApiProblem', async () => {
    const controller = new AbortController();
    const slow = (async (_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'));
        // Like the real fetch: a signal that is already aborted rejects at once.
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener('abort', abort);
      })) as typeof fetch;
    const api = createApiClient({
      baseUrl: 'https://api.example.com',
      fetch: slow,
    });
    const pending = api
      .request(machineDetailContract, {
        params: { ip: '192.0.2.10' },
        signal: controller.signal,
      })
      .catch((e: unknown) => e);
    controller.abort();
    const error = await pending;
    expect(error).not.toBeInstanceOf(ApiProblem);
    expect((error as Error).name).toBe('AbortError');
  });

  it('never makes a request for an invalid machine IP', async () => {
    const { api, seen } = client(() => json(200, mockMachineDetail));
    const error = (await api
      .request(machineDetailContract, { params: { ip: 'not-an-ip' } })
      .catch((e: unknown) => e)) as ApiProblem;
    expect(error.code).toBe('invalid_request');
    expect(seen).toEqual([]);
  });
});

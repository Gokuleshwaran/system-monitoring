// The typed API client (E8-3). A call is described by an endpoint contract from `@smd/api-contracts`: the path and
// method come from it, and the response is parsed with the contract's own schema, so a screen only ever sees data
// that satisfies the contract. A failure is always an `ApiProblem`. The token comes from `getToken` on every request
// (the Supabase session, E8-4); a 401 `session_invalid` calls `onUnauthorized` once so the app can sign the user out.
import { REQUEST_ID_HEADER, problemDetailsSchema } from '@smd/api-contracts';
import type { EndpointContract } from '@smd/api-contracts';
import type { z } from 'zod';
import { buildPath, buildQuery } from './path';
import type { PathParams, QueryParams } from './path';
import { ApiProblem } from './problem';

export type ResponseOf<C extends EndpointContract> = z.output<C['response']>;

export interface RequestOptions {
  readonly params?: PathParams;
  readonly query?: QueryParams;
  /** The JSON body of a write. */
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

export interface ApiClientOptions {
  readonly baseUrl: string;
  readonly getToken?: () => Promise<string | null> | string | null;
  readonly onUnauthorized?: () => void;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

export interface ApiClient {
  request<C extends EndpointContract>(
    contract: C,
    options?: RequestOptions,
  ): Promise<ResponseOf<C>>;
}

function requestIdOf(response: Response): string | undefined {
  return response.headers.get(REQUEST_ID_HEADER) ?? undefined;
}

function retryAfterOf(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  const seconds = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  return text === '' ? undefined : (JSON.parse(text) as unknown);
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const doFetch = options.fetch ?? ((...args) => fetch(...args));
  const base = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function request<C extends EndpointContract>(
    contract: C,
    requestOptions: RequestOptions = {},
  ): Promise<ResponseOf<C>> {
    const url = `${base}${buildPath(contract.path, requestOptions.params)}${buildQuery(requestOptions.query)}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (contract.auth === 'session') {
      const token = await options.getToken?.();
      if (token !== null && token !== undefined) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    }
    const hasBody = requestOptions.body !== undefined;
    if (hasBody) headers['Content-Type'] = 'application/json';

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = requestOptions.signal
      ? AbortSignal.any([requestOptions.signal, timeout])
      : timeout;

    let response: Response;
    try {
      response = await doFetch(url, {
        method: contract.method,
        headers,
        ...(hasBody ? { body: JSON.stringify(requestOptions.body) } : {}),
        signal,
      });
    } catch (error) {
      // A caller's own abort is not a failure to report.
      if (requestOptions.signal?.aborted) throw error;
      throw new ApiProblem({
        code: timeout.aborted ? 'timeout' : 'network_error',
        status: 0,
        message: timeout.aborted
          ? 'The server took too long to answer'
          : 'The server could not be reached',
        retryable: true,
      });
    }

    const requestId = requestIdOf(response);
    if (!response.ok) {
      let parsed: ReturnType<typeof problemDetailsSchema.safeParse> | undefined;
      try {
        parsed = problemDetailsSchema.safeParse(await readJson(response));
      } catch {
        parsed = undefined;
      }
      const problem =
        parsed?.success === true
          ? new ApiProblem({
              code: parsed.data.code,
              status: response.status,
              message: parsed.data.detail,
              requestId: parsed.data.request_id,
              retryable: parsed.data.retryable,
              retryAfterSeconds:
                parsed.data.retry_after_seconds ?? retryAfterOf(response),
              fieldErrors: parsed.data.errors,
            })
          : new ApiProblem({
              code: 'unexpected_response',
              status: response.status,
              message: `The server answered with status ${response.status}`,
              requestId,
              retryable: response.status >= 500,
              retryAfterSeconds: retryAfterOf(response),
            });
      if (problem.code === 'session_invalid') options.onUnauthorized?.();
      throw problem;
    }

    let body: unknown;
    try {
      body = await readJson(response);
    } catch {
      throw new ApiProblem({
        code: 'invalid_response',
        status: response.status,
        message: 'The server answer was not valid JSON',
        requestId,
        retryable: false,
      });
    }
    const checked = contract.response.safeParse(body);
    if (!checked.success) {
      // Field paths only: the data itself is never put into the error.
      const paths = checked.error.issues
        .slice(0, 5)
        .map((issue) => issue.path.join('.') || '$')
        .join(', ');
      throw new ApiProblem({
        code: 'invalid_response',
        status: response.status,
        message: `The server answer did not match the contract (${paths})`,
        requestId,
        retryable: false,
      });
    }
    return checked.data as ResponseOf<C>;
  }

  return { request };
}

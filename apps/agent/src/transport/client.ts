// The HTTPS client of the agent (E5-4). Built on `node:https` (no dependency): the global `fetch` cannot take
// a custom CA without importing `undici`, and decision P approved no new dependency. HTTPS only, certificate
// and hostname validation always on, TLS 1.2 or newer, redirects never followed (the credential must not
// follow one), timeouts, a capped response, a request id per call, and every outcome classified for the
// delivery loop. The credential comes through the `CredentialProvider` interface and is used once per call,
// only to build the Authorization header; it is never logged or part of any outcome.
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { PROBLEM_CONTENT_TYPE, REQUEST_ID_HEADER } from '@smd/api-contracts';
import type { z } from 'zod';
import { classifyFailure } from './classify.js';
import type { RetryReason, TransportOutcome } from './classify.js';
import type { CredentialProvider } from './credentials.js';
import { parseServerUrl } from './server-url.js';

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** A response larger than this is not an acknowledgement of ours (they are a few hundred bytes). */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface TransportClientOptions {
  readonly serverUrl: string;
  readonly credentials: CredentialProvider;
  /** Trust anchors (PEM), from `loadTrustedCertificates`. */
  readonly ca: readonly string[];
  readonly agentVersion: string;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly newRequestId?: () => string;
}

export interface PostOptions {
  /** Overrides the generated request id (the delivery loop reuses none: every attempt is a new request). */
  readonly requestId?: string;
  /** Abandons the request (at shutdown): the outcome is a retryable `network` failure, nothing is lost. */
  readonly signal?: AbortSignal;
}

interface RawResponse {
  readonly status: number;
  readonly retryAfter: string | undefined;
  readonly contentType: string | undefined;
  readonly text: string;
}

/** What the delivery code needs from a transport; `TransportClient` and the test fakes both provide it. */
/** What the enrollment command needs: a POST that carries no credential. */
export interface AnonymousPoster {
  postAnonymous<T>(
    path: string,
    bodyText: string,
    schema: z.ZodType<T>,
    options?: PostOptions,
  ): Promise<TransportOutcome<T>>;
}

export interface Poster {
  post<T>(
    path: string,
    bodyText: string,
    schema: z.ZodType<T>,
    options?: PostOptions,
  ): Promise<TransportOutcome<T>>;
}

/**
 * Turns a raw HTTP answer into an outcome. Shared by the real client and the in-process fakes of the tests, so
 * both classify identically. A 2xx is a success only when its body matches `schema`.
 */
export function interpretResponse<T>(
  raw: {
    readonly status: number;
    readonly retryAfter?: string | undefined;
    readonly text: string;
  },
  schema: z.ZodType<T>,
  requestId: string,
): TransportOutcome<T> {
  let json: unknown;
  try {
    json = raw.text === '' ? undefined : (JSON.parse(raw.text) as unknown);
  } catch {
    json = undefined;
  }
  if (raw.status >= 200 && raw.status < 300) {
    const parsed = schema.safeParse(json);
    return parsed.success
      ? { kind: 'success', status: raw.status, data: parsed.data, requestId }
      : {
          kind: 'retry',
          reason: 'bad_response',
          requestId,
          status: raw.status,
        };
  }
  return classifyFailure({
    status: raw.status,
    retryAfterHeader: raw.retryAfter,
    json,
    requestId,
  });
}

class TransportFailure extends Error {
  constructor(readonly reason: RetryReason) {
    super(reason);
  }
}

const TLS_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PROTOCOL_VERSION',
]);

function failureReason(error: unknown): RetryReason {
  if (error instanceof TransportFailure) return error.reason;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') {
    if (TLS_ERROR_CODES.has(code) || code.startsWith('ERR_SSL')) return 'tls';
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'timeout';
  }
  return 'network';
}

export class TransportClient implements Poster, AnonymousPoster {
  private readonly base: URL;
  private readonly agent: https.Agent;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly newRequestId: () => string;

  constructor(private readonly options: TransportClientOptions) {
    this.base = parseServerUrl(options.serverUrl);
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.newRequestId = options.newRequestId ?? randomUUID;
    this.agent = new https.Agent({
      keepAlive: true,
      maxSockets: 1,
      ca: [...options.ca],
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
    });
  }

  /** Closes idle connections. Safe to call twice. */
  close(): void {
    this.agent.destroy();
  }

  /**
   * POSTs a JSON body and classifies the answer. `schema` validates the success body: a 2xx whose body does
   * not match is `bad_response` (retried; the API answers a repeated `batch_id` with `already_accepted`),
   * so a batch is only ever acknowledged on a body the agent understood.
   */
  async post<T>(
    path: string,
    bodyText: string,
    schema: z.ZodType<T>,
    options: PostOptions = {},
  ): Promise<TransportOutcome<T>> {
    const requestId = options.requestId ?? this.newRequestId();
    const credentials = this.options.credentials.get();
    if (credentials === null) {
      return { kind: 'paused', reason: 'credential_missing', requestId };
    }

    let response: RawResponse;
    try {
      response = await this.send(
        path,
        bodyText,
        requestId,
        {
          agentId: credentials.agentId,
          secret: credentials.secret.reveal(),
        },
        options.signal,
      );
    } catch (error) {
      return { kind: 'retry', reason: failureReason(error), requestId };
    }

    return interpretResponse(
      {
        status: response.status,
        retryAfter: response.retryAfter,
        text: response.text,
      },
      schema,
      requestId,
    );
  }

  /**
   * POSTs without any credential: only the enrollment request (A1), whose body carries the one-time token. Same TLS
   * rules, limits and classification as `post`. Never use it for anything else.
   */
  async postAnonymous<T>(
    path: string,
    bodyText: string,
    schema: z.ZodType<T>,
    options: PostOptions = {},
  ): Promise<TransportOutcome<T>> {
    const requestId = options.requestId ?? this.newRequestId();
    let response: RawResponse;
    try {
      response = await this.send(
        path,
        bodyText,
        requestId,
        null,
        options.signal,
      );
    } catch (error) {
      return { kind: 'retry', reason: failureReason(error), requestId };
    }
    return interpretResponse(
      {
        status: response.status,
        retryAfter: response.retryAfter,
        text: response.text,
      },
      schema,
      requestId,
    );
  }

  private send(
    path: string,
    bodyText: string,
    requestId: string,
    auth: { readonly agentId: string; readonly secret: string } | null,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const body = Buffer.from(bodyText, 'utf8');
    const url = new URL(path, this.base);
    return new Promise<RawResponse>((resolve, reject) => {
      let settled = false;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        clearTimeout(connectTimer);
        action();
      };
      const request = https.request(
        {
          agent: this.agent,
          method: 'POST',
          hostname: url.hostname,
          port: url.port === '' ? 443 : Number(url.port),
          path: url.pathname,
          headers: {
            // Enrollment (A1) has no credential yet: the one-time token travels in the body instead.
            ...(auth === null
              ? {}
              : {
                  Authorization: `Bearer ${auth.secret}`,
                  'X-Agent-Id': auth.agentId,
                }),
            [REQUEST_ID_HEADER]: requestId,
            'Content-Type': 'application/json',
            'Content-Length': body.length,
            Accept: `application/json, ${PROBLEM_CONTENT_TYPE}`,
            'User-Agent': `smd-agent/${this.options.agentVersion}`,
          },
        },
        (res: IncomingMessage) => {
          // A redirect is never followed: answer with its status and stop reading.
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              // Settle first: destroying the response also emits 'aborted', which must not win.
              finish(() => reject(new TransportFailure('bad_response')));
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () =>
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                retryAfter: firstHeader(res.headers['retry-after']),
                contentType: firstHeader(res.headers['content-type']),
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            ),
          );
          res.on('error', (error) => finish(() => reject(error)));
          res.on('aborted', () =>
            finish(() => reject(new TransportFailure('network'))),
          );
        },
      );
      const totalTimer = setTimeout(() => {
        request.destroy();
        finish(() => reject(new TransportFailure('timeout')));
      }, this.requestTimeoutMs);
      const connectTimer = setTimeout(() => {
        request.destroy();
        finish(() => reject(new TransportFailure('timeout')));
      }, this.connectTimeoutMs);
      request.on('socket', (socket) => {
        // A reused keep-alive socket is already connected; a new one has until the TLS handshake finishes.
        if (!socket.connecting) clearTimeout(connectTimer);
        else socket.once('secureConnect', () => clearTimeout(connectTimer));
      });
      request.on('error', (error) => finish(() => reject(error)));
      const onAbort = (): void => {
        request.destroy();
        finish(() => reject(new TransportFailure('network')));
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      request.once('close', () =>
        signal?.removeEventListener('abort', onAbort),
      );
      request.end(body);
    });
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

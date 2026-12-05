// Test double of the API for the delivery tests (E5-5, E5-11). It stands in for the transport (`Poster`):
// requests are validated with the real contract parsers, duplicates are detected by `batch_id` like the real
// ledger, failures are injected from a script, and every answer goes through `interpretResponse`, the same
// classification the real client uses. No network, so these tests also run on machines whose security
// software intercepts TLS.
import {
  DEFAULT_AGENT_CONFIG,
  createProblem,
  heartbeatContract,
  heartbeatRequestSchema,
  parseMetricsBatch,
  parseProcessInventory,
  parseTopProcesses,
  problemResponse,
} from '@smd/api-contracts';
import type { AgentConfig } from '@smd/api-contracts';
import type { ErrorCode } from '@smd/shared-types';
import type { z } from 'zod';
import { STREAM_PATHS } from '../batching/index.js';
import { interpretResponse } from '../transport/client.js';
import type {
  PostOptions,
  Poster,
  TransportOutcome,
} from '../transport/index.js';

export type Behavior =
  | { readonly kind: 'ok' }
  /** The connection fails before the server sees the request (nothing is stored). */
  | { readonly kind: 'drop' }
  /** The server stores the batch and answers, but the answer is lost on the way back. */
  | { readonly kind: 'accept_then_drop' }
  | { readonly kind: 'timeout' }
  | {
      readonly kind: 'status';
      readonly status: number;
      readonly text: string;
      readonly retryAfter?: string;
    }
  | {
      readonly kind: 'problem';
      readonly code: ErrorCode;
      readonly retryAfterSeconds?: number;
    };

export type RawAnswer =
  | { readonly kind: 'drop' }
  | { readonly kind: 'hang' }
  | {
      readonly kind: 'response';
      readonly status: number;
      readonly text: string;
      readonly retryAfter: string | undefined;
    };

export interface SeenRequest {
  readonly path: string;
  readonly requestId: string;
  readonly body: Record<string, unknown>;
  readonly behavior: Behavior['kind'];
}

export interface FakeApiOptions {
  /** The server clock, for the sample-time window. */
  readonly now?: () => Date;
  /** Reject the batch when a top list is longer than this. */
  readonly topN?: number;
}

export class FakeApi implements Poster {
  readonly requests: SeenRequest[] = [];
  /** Accepted batches by id: what the real `ingest_batches` ledger would hold. */
  readonly ledger = new Map<
    string,
    { path: string; sampleTimes: string[]; response: unknown }
  >();
  /** Every accepted sample time, in the order the server stored them. */
  readonly stored: string[] = [];
  /**
   * The IP the server has associated with the agent (decision C). `undefined` until the first heartbeat. Data
   * requests that claim another IP get `409 agent_ip_mismatch`; a heartbeat re-associates.
   */
  associatedIp: string | undefined;
  /**
   * Every IP the agent has held (the server's `agent_ip_history`). A data request may carry data collected under
   * an older IP (`collected_ip`) only if the agent held that IP, otherwise `400 collected_ip_not_held`.
   */
  readonly heldIps = new Set<string>();
  /** The configuration the heartbeat serves, and its version. */
  serverConfig: { version: number; config: AgentConfig } = {
    version: 1,
    config: DEFAULT_AGENT_CONFIG,
  };
  requiredAction: 'none' | 're_enroll' = 'none';
  /** An admin asked for a credential rotation (E6-6): the heartbeat answer carries `rotate_credential: true`. */
  rotateCredential = false;
  readonly heartbeats: Array<Record<string, unknown>> = [];
  readonly script: Behavior[] = [];
  default: Behavior = { kind: 'ok' };
  private sequence = 0;
  private readonly now: () => Date;

  constructor(private readonly options: FakeApiOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Queues behaviors for the next requests, in order; once used up, `default` applies. */
  enqueue(...behaviors: Behavior[]): this {
    this.script.push(...behaviors);
    return this;
  }

  get acceptedBatchIds(): string[] {
    return [...this.ledger.keys()];
  }

  async post<T>(
    path: string,
    bodyText: string,
    schema: z.ZodType<T>,
    options: PostOptions = {},
  ): Promise<TransportOutcome<T>> {
    this.sequence += 1;
    const requestId = options.requestId ?? `fake-${this.sequence}`;
    const answer = this.respondRaw(path, bodyText, requestId);
    switch (answer.kind) {
      case 'drop':
        return { kind: 'retry', reason: 'network', requestId };
      case 'hang':
        return { kind: 'retry', reason: 'timeout', requestId };
      case 'response':
        return interpretResponse(
          {
            status: answer.status,
            text: answer.text,
            retryAfter: answer.retryAfter,
          },
          schema,
          requestId,
        );
    }
  }

  /**
   * One request as raw HTTP: what the server would put on the wire. `post` turns it into an outcome through
   * `interpretResponse`; the HTTPS test server in `fake-api-server.ts` writes it to a real socket.
   */
  respondRaw(path: string, bodyText: string, requestId: string): RawAnswer {
    const behavior = this.script.shift() ?? this.default;
    const body = JSON.parse(bodyText) as Record<string, unknown>;
    this.requests.push({ path, requestId, body, behavior: behavior.kind });

    switch (behavior.kind) {
      case 'drop':
        return { kind: 'drop' };
      case 'timeout':
        return { kind: 'hang' };
      case 'status':
        return {
          kind: 'response',
          status: behavior.status,
          text: behavior.text,
          retryAfter: behavior.retryAfter,
        };
      case 'problem': {
        const response = problemResponse(
          createProblem({
            code: behavior.code,
            requestId,
            instance: path,
            ...(behavior.retryAfterSeconds === undefined
              ? {}
              : { retryAfterSeconds: behavior.retryAfterSeconds }),
          }),
        );
        return {
          kind: 'response',
          status: response.status,
          text: JSON.stringify(response.body),
          retryAfter: response.headers['Retry-After'],
        };
      }
      case 'ok':
      case 'accept_then_drop': {
        const answer = this.handle(path, body, requestId);
        if (behavior.kind === 'accept_then_drop' && answer.status === 200) {
          return { kind: 'drop' };
        }
        return {
          kind: 'response',
          status: answer.status,
          text: JSON.stringify(answer.body),
          retryAfter: undefined,
        };
      }
    }
  }

  /** The real server's job: validate, deduplicate by batch id, persist, acknowledge. */
  private handle(
    path: string,
    body: Record<string, unknown>,
    requestId: string,
  ): { status: number; body: unknown } {
    const serverTime = this.now().toISOString();
    if (path === heartbeatContract.path)
      return this.heartbeat(path, body, requestId, serverTime);

    if (
      this.associatedIp !== undefined &&
      body['reported_ip'] !== this.associatedIp
    ) {
      return this.invalid(path, requestId, 'agent_ip_mismatch');
    }
    const collectedIp = body['collected_ip'] ?? body['reported_ip'];
    if (
      collectedIp !== body['reported_ip'] &&
      !this.heldIps.has(String(collectedIp))
    ) {
      return this.invalid(path, requestId, 'collected_ip_not_held');
    }
    const batchId = String(body['batch_id']);

    const existing = this.ledger.get(batchId);
    if (existing !== undefined) {
      return {
        status: 200,
        body: {
          ...(existing.response as object),
          already_accepted: true,
          server_time: serverTime,
        },
      };
    }

    let times: string[];
    let response: Record<string, unknown>;
    if (path === STREAM_PATHS.metrics) {
      const parsed = parseMetricsBatch(body, this.now());
      if (!parsed.ok) return this.invalid(path, requestId, parsed.code);
      const batch = parsed.batch;
      times = [...batch.fast, ...batch.slow, ...batch.devices].map(
        (sample) => sample.sample_time,
      );
      response = {
        batch_id: batchId,
        already_accepted: false,
        accepted: {
          fast: batch.fast.length,
          slow: batch.slow.length,
          devices: batch.devices.length,
        },
        duplicate_samples: 0,
        server_time: serverTime,
      };
    } else if (path === STREAM_PATHS.top) {
      const parsed = parseTopProcesses(body, this.options.topN);
      if (!parsed.ok) return this.invalid(path, requestId, parsed.code);
      times = parsed.data.snapshots.map((snapshot) => snapshot.sample_time);
      response = {
        batch_id: batchId,
        already_accepted: false,
        accepted: parsed.data.snapshots.length,
        duplicate_samples: 0,
        server_time: serverTime,
      };
    } else {
      const parsed = parseProcessInventory(body);
      if (!parsed.ok) return this.invalid(path, requestId, parsed.code);
      times = [parsed.data.captured_at];
      response = {
        batch_id: batchId,
        already_accepted: false,
        process_count: parsed.data.processes.length,
        server_time: serverTime,
      };
    }
    this.ledger.set(batchId, { path, sampleTimes: times, response });
    this.stored.push(...times);
    return { status: 200, body: response };
  }

  private heartbeat(
    path: string,
    body: Record<string, unknown>,
    requestId: string,
    serverTime: string,
  ): { status: number; body: unknown } {
    const parsed = heartbeatRequestSchema.safeParse(body);
    if (!parsed.success)
      return this.invalid(path, requestId, 'validation_failed');
    this.heartbeats.push(body);
    const request = parsed.data;
    const ipChanged =
      this.associatedIp !== undefined &&
      this.associatedIp !== request.reported_ip;
    this.associatedIp = request.reported_ip;
    this.heldIps.add(request.reported_ip);
    const current = this.serverConfig;
    return {
      status: 200,
      body: {
        server_time: serverTime,
        machine_ip: this.associatedIp,
        ip_changed: ipChanged,
        config_version: current.version,
        ...(request.config_version !== current.version
          ? { config: current.config }
          : {}),
        required_action: this.requiredAction,
        ...(this.rotateCredential ? { rotate_credential: true } : {}),
      },
    };
  }

  private invalid(
    path: string,
    requestId: string,
    code: ErrorCode,
  ): { status: number; body: unknown } {
    const response = problemResponse(
      createProblem({ code, requestId, instance: path }),
    );
    return { status: response.status, body: response.body };
  }
}

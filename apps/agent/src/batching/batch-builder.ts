// The batch builder (E5-3): turns queued rows into frozen, contract-valid requests for the three independent
// streams (metrics, top processes, inventory). The store freezes a batch (one `batch_id`, one IP, the oldest
// rows within the count and size limits) in a single transaction, so a retry, restart or crash resends exactly
// the same batch. Sample times are never touched. Nothing here talks to the network.
import { randomUUID } from 'node:crypto';
import {
  isWithinBodyLimit,
  isWithinInventoryBodyLimit,
  metricsBatchSchema,
  processInventoryRequestSchema,
  topProcessesRequestSchema,
  zodErrorToFieldErrors,
} from '@smd/api-contracts';
import type { FieldError } from '@smd/api-contracts';
import {
  MAX_BATCH_SAMPLES,
  MAX_INVENTORY_BODY_BYTES,
  MAX_TOP_SNAPSHOTS,
  API_BASE_PATH,
} from '@smd/shared-types';
import type {
  BatchLimits,
  BatchStream,
  QueueStore,
  StoredBatch,
} from '../queue/index.js';

const KIB = 1024;

/** Headroom under the 1 MiB request limit for the envelope (ids, timestamps, keys) and brackets. */
const BODY_BUDGET_METRICS = 900 * KIB;
const BODY_BUDGET_INVENTORY = MAX_INVENTORY_BODY_BYTES - 100 * KIB;

export function limitsFor(stream: BatchStream): BatchLimits {
  switch (stream) {
    case 'metrics':
      return {
        maxItems: MAX_BATCH_SAMPLES,
        maxBodyBytes: BODY_BUDGET_METRICS,
      };
    case 'top':
      return {
        maxItems: MAX_TOP_SNAPSHOTS,
        maxBodyBytes: BODY_BUDGET_METRICS,
      };
    case 'inventory':
      return { maxItems: 1, maxBodyBytes: BODY_BUDGET_INVENTORY };
  }
}

/** The endpoint path of each stream (docs/api/contracts.md A3, A4, A5). */
export const STREAM_PATHS: Readonly<Record<BatchStream, string>> = {
  metrics: `${API_BASE_PATH}/agent/metrics`,
  top: `${API_BASE_PATH}/agent/processes/top`,
  inventory: `${API_BASE_PATH}/agent/processes/inventory`,
};

export interface BatchBuilderOptions {
  readonly newId?: () => string;
  readonly now?: () => Date;
}

/** Freezes the next batch of a stream for the IP the agent is currently associated with. */
export class BatchBuilder {
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(
    private readonly store: QueueStore,
    options: BatchBuilderOptions = {},
  ) {
    this.newId = options.newId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
  }

  /** The oldest unacknowledged batch of the stream, or a newly frozen one, or null when nothing is pending. */
  next(stream: BatchStream, ip: string): StoredBatch | null {
    return this.store.nextBatch(stream, {
      ip,
      limits: limitsFor(stream),
      newId: this.newId,
      now: this.now().getTime(),
    });
  }

  /**
   * The oldest batch held under an IP other than `currentIp`, or null. It is sent with
   * `reported_ip` = the current IP and `collected_ip` = its own IP (`buildRequest`).
   */
  nextHeld(stream: BatchStream, currentIp: string): StoredBatch | null {
    return this.store.nextHeldBatch(stream, {
      ip: currentIp,
      limits: limitsFor(stream),
      newId: this.newId,
      now: this.now().getTime(),
    });
  }
}

export interface BuiltRequest {
  readonly ok: true;
  readonly stream: BatchStream;
  readonly path: string;
  readonly batchId: string;
  /** The exact JSON text to send. */
  readonly bodyText: string;
  readonly bodyBytes: number;
  readonly itemCount: number;
}

/** Why a stored batch cannot be sent. Carries field paths only, never values. */
export interface RequestRejected {
  readonly ok: false;
  readonly stream: BatchStream;
  readonly batchId: string;
  readonly reason: 'invalid' | 'too_large';
  readonly errors: readonly FieldError[];
}

export type BuildResult = BuiltRequest | RequestRejected;

export interface BuildOptions {
  /** Epoch ms of this attempt; `sent_at` is regenerated on every attempt, the batch itself is not. */
  readonly sentAt: Date;
  /** The `reported_ip` claim (contract 2.11); defaults to the batch's own IP. */
  readonly reportedIp?: string;
  /**
   * The IP the batch was collected under. Sent as `collected_ip` only when it differs from `reported_ip` (a held
   * batch of an older IP); the API treats a missing `collected_ip` as `reported_ip`.
   */
  readonly collectedIp?: string;
}

function envelope(
  batch: StoredBatch,
  options: BuildOptions,
): Record<string, unknown> {
  const reported = options.reportedIp ?? batch.ip;
  return {
    batch_id: batch.batchId,
    sent_at: options.sentAt.toISOString(),
    reported_ip: reported,
    ...(options.collectedIp !== undefined && options.collectedIp !== reported
      ? { collected_ip: options.collectedIp }
      : {}),
  };
}

function bodyFor(
  batch: StoredBatch,
  options: BuildOptions,
): {
  body: Record<string, unknown>;
  schema:
    | typeof metricsBatchSchema
    | typeof topProcessesRequestSchema
    | typeof processInventoryRequestSchema;
} {
  const head = envelope(batch, options);
  switch (batch.stream) {
    case 'metrics': {
      const of = (kind: string): unknown[] =>
        batch.items
          .filter((item) => item.kind === kind)
          .map((item) => item.body);
      return {
        body: {
          ...head,
          fast: of('fast'),
          slow: of('slow'),
          devices: of('devices'),
        },
        schema: metricsBatchSchema,
      };
    }
    case 'top':
      return {
        body: { ...head, snapshots: batch.items.map((item) => item.body) },
        schema: topProcessesRequestSchema,
      };
    case 'inventory':
      return {
        body: { ...head, ...(batch.items[0]?.body as Record<string, unknown>) },
        schema: processInventoryRequestSchema,
      };
  }
}

/**
 * Builds and validates the request of a frozen batch against the contract schemas and the body limit. A
 * batch that fails is a corrupt or oversized one; the delivery loop drops and counts it (it could never be
 * accepted, and must not block the queue). The error paths never contain sample values.
 */
export function buildRequest(
  batch: StoredBatch,
  options: BuildOptions,
): BuildResult {
  const { body, schema } = bodyFor(batch, options);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      stream: batch.stream,
      batchId: batch.batchId,
      reason: 'invalid',
      errors: zodErrorToFieldErrors(parsed.error),
    };
  }
  const bodyText = JSON.stringify(body);
  const bodyBytes = Buffer.byteLength(bodyText);
  const within =
    batch.stream === 'inventory'
      ? isWithinInventoryBodyLimit(bodyBytes)
      : isWithinBodyLimit(bodyBytes);
  if (!within) {
    return {
      ok: false,
      stream: batch.stream,
      batchId: batch.batchId,
      reason: 'too_large',
      errors: [],
    };
  }
  return {
    ok: true,
    stream: batch.stream,
    path: STREAM_PATHS[batch.stream],
    batchId: batch.batchId,
    bodyText,
    bodyBytes,
    itemCount: batch.items.length,
  };
}

// One delivery step (E5-5): take the oldest frozen batch of a stream, mark it in flight, send it and settle it
// from the classified outcome. A batch leaves the queue only on an acknowledgement the agent understood (a 2xx
// whose body matches the contract and echoes the batch id) or on a recognized, non-retryable 400/413 (it can
// never be accepted). After a crash or a lost response the same batch goes out again with the same batch id:
// the API answers a repeat with `already_accepted`, so replay is idempotent (CLAUDE.md section 7).
import {
  metricsAckSchema,
  processInventoryAckSchema,
  topProcessesAckSchema,
} from '@smd/api-contracts';
import type { z } from 'zod';
import { BatchBuilder, buildRequest } from '../batching/index.js';
import type { Logger } from '../logging/types.js';
import type { BatchStream, QueueStore } from '../queue/index.js';
import type {
  PauseReason,
  Poster,
  TransportOutcome,
} from '../transport/index.js';

const ACK_SCHEMAS: Readonly<
  Record<BatchStream, z.ZodType<{ batch_id: string }>>
> = {
  metrics: metricsAckSchema,
  top: topProcessesAckSchema,
  inventory: processInventoryAckSchema,
};

export type RetryOutcome = Extract<TransportOutcome<never>, { kind: 'retry' }>;

export type StepResult =
  | { readonly kind: 'idle' }
  /** No verified IP yet (the enrollment gate): nothing is sent. */
  | { readonly kind: 'no_ip' }
  | {
      readonly kind: 'acknowledged';
      readonly stream: BatchStream;
      readonly batchId: string;
      readonly items: number;
      readonly alreadyAccepted: boolean;
    }
  | {
      readonly kind: 'rejected';
      readonly stream: BatchStream;
      readonly batchId: string;
      readonly reason: 'invalid' | 'too_large' | 'server';
    }
  | {
      readonly kind: 'retry';
      readonly stream: BatchStream;
      readonly batchId: string;
      readonly outcome: RetryOutcome;
    }
  | { readonly kind: 'paused'; readonly reason: PauseReason }
  | { readonly kind: 'revoked' };

export interface DelivererDeps {
  readonly store: QueueStore;
  readonly builder: BatchBuilder;
  readonly poster: Poster;
  /** The IP the agent is associated with, or null before it is verified. Only its batches are sent. */
  readonly getIp: () => string | null;
  readonly logger: Logger;
  readonly now?: () => Date;
  /** Aborted at shutdown to abandon the request in flight (the batch stays queued). */
  readonly signal?: AbortSignal;
}

export interface DeliveryCounters {
  acknowledgedBatches: number;
  acknowledgedItems: number;
  alreadyAcceptedBatches: number;
  rejectedBatches: number;
  retriedAttempts: number;
}

export class Deliverer {
  readonly counters: DeliveryCounters = {
    acknowledgedBatches: 0,
    acknowledgedItems: 0,
    alreadyAcceptedBatches: 0,
    rejectedBatches: 0,
    retriedAttempts: 0,
  };
  private readonly now: () => Date;

  constructor(private readonly deps: DelivererDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async deliverOnce(stream: BatchStream): Promise<StepResult> {
    const { store, logger } = this.deps;
    const ip = this.deps.getIp();
    if (ip === null) return { kind: 'no_ip' };
    // The current IP first; then what was collected under an older IP, oldest first, sent as the current IP
    // reporting data it collected under its own (`collected_ip`). A batch never changes the IP it carries.
    const current = this.deps.builder.next(stream, ip);
    const batch = current ?? this.deps.builder.nextHeld(stream, ip);
    if (batch === null) return { kind: 'idle' };
    const held = current === null;

    const request = buildRequest(batch, {
      sentAt: this.now(),
      ...(held ? { reportedIp: ip, collectedIp: batch.ip } : {}),
    });
    if (!request.ok) {
      // A stored batch that can never be valid must not block the queue: drop and count it. Paths only.
      store.rejectBatch(batch.batchId);
      this.counters.rejectedBatches += 1;
      logger.log(
        'error',
        'delivery',
        'A queued batch was invalid and was dropped',
        {
          stream,
          batch_id: batch.batchId,
          reason: request.reason,
          fields: request.errors.slice(0, 5).map((error) => error.path),
        },
      );
      return {
        kind: 'rejected',
        stream,
        batchId: batch.batchId,
        reason: request.reason,
      };
    }

    store.beginAttempt(batch.batchId);
    const outcome = await this.deps.poster.post(
      request.path,
      request.bodyText,
      ACK_SCHEMAS[stream],
      this.deps.signal === undefined ? {} : { signal: this.deps.signal },
    );

    switch (outcome.kind) {
      case 'success': {
        if (outcome.data.batch_id !== batch.batchId) {
          // An acknowledgement of some other batch is not ours: keep the data and send again.
          store.releaseBatch(batch.batchId);
          this.counters.retriedAttempts += 1;
          return {
            kind: 'retry',
            stream,
            batchId: batch.batchId,
            outcome: {
              kind: 'retry',
              reason: 'bad_response',
              requestId: outcome.requestId,
              status: outcome.status,
            },
          };
        }
        store.acknowledgeBatch(batch.batchId);
        const alreadyAccepted =
          (outcome.data as { already_accepted?: boolean }).already_accepted ===
          true;
        this.counters.acknowledgedBatches += 1;
        this.counters.acknowledgedItems += request.itemCount;
        if (alreadyAccepted) this.counters.alreadyAcceptedBatches += 1;
        return {
          kind: 'acknowledged',
          stream,
          batchId: batch.batchId,
          items: request.itemCount,
          alreadyAccepted,
        };
      }
      case 'rejected':
        store.rejectBatch(batch.batchId);
        this.counters.rejectedBatches += 1;
        logger.log(
          'error',
          'delivery',
          'The API rejected a batch for good; it was dropped',
          {
            stream,
            batch_id: batch.batchId,
            status: outcome.status,
            code: outcome.code,
            request_id: outcome.requestId,
          },
        );
        return {
          kind: 'rejected',
          stream,
          batchId: batch.batchId,
          reason: 'server',
        };
      case 'retry':
        store.releaseBatch(batch.batchId);
        this.counters.retriedAttempts += 1;
        return { kind: 'retry', stream, batchId: batch.batchId, outcome };
      case 'paused':
        store.releaseBatch(batch.batchId);
        return { kind: 'paused', reason: outcome.reason };
      case 'revoked':
        store.releaseBatch(batch.batchId);
        return { kind: 'revoked' };
    }
  }
}

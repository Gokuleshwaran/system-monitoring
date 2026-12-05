// The agent's side of the two-phase credential rotation (E6-9, docs/security/enrollment-credentials-design.md 4.5).
// The server never holds a credential in plaintext: the AGENT generates the new secret, keeps it, and registers only
// its SHA-256.
//
//   1. an admin asks; the heartbeat answers `rotate_credential: true`   -> `onRotateRequested()`
//   2. generate a new secret and SAVE IT to the store FIRST (so a crash cannot lose it), then register its hash (A6)
//   3. start using the new credential; for ten minutes the server accepts the old or the new one
//   4. the first successful request with the new credential makes it the credential: the store promotes it, the old
//      secret is forgotten (`decorate` watches the outcomes of every request)
//   5. if the server refuses the new credential, fall back to the old one (the rotation may not have been registered
//      or it expired); the next heartbeat asks again and the registration is repeated with the SAME hash
//   6. after a crash with a pending credential on disk, a `credential_invalid` for the old one is retried once with the
//      pending one (the server may already have promoted it)
// A read-only store (a Docker secret) cannot rotate: the agent says so once and keeps its credential; the admin uses
// the immediate rotation (M6) instead.
import {
  rotateOwnCredentialContract,
  rotateOwnCredentialResponseSchema,
} from '@smd/api-contracts';
import { createHash, randomBytes } from 'node:crypto';
import type { Logger } from '../logging/types.js';
import type { Poster, PostOptions } from '../transport/client.js';
import type { TransportOutcome } from '../transport/classify.js';
import type { CredentialHolder } from './holder.js';
import { newCredentialSecret } from './holder.js';
import type { CredentialStore } from './types.js';

export interface RotationDeps {
  readonly store: CredentialStore;
  readonly holder: CredentialHolder;
  /** The undecorated transport: the registration is authenticated with whatever the holder serves. */
  readonly poster: Poster;
  readonly logger: Logger;
  readonly random?: (bytes: number) => Buffer;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export class RotationManager {
  private busy = false;
  private warnedReadOnly = false;
  private readonly random: (bytes: number) => Buffer;

  constructor(private readonly deps: RotationDeps) {
    this.random = deps.random ?? randomBytes;
  }

  /** At start: a pending credential left on disk by a crash is kept (not used yet) for the one retry of step 6. */
  async recover(): Promise<void> {
    const next = await this.deps.store.readNext();
    if (next !== null) {
      this.deps.holder.setNext(next);
      this.deps.logger.log(
        'info',
        'credentials',
        'A pending credential from an earlier rotation was found',
      );
    }
  }

  /** The heartbeat said an admin asked for a rotation. One at a time; never throws. */
  async onRotateRequested(): Promise<void> {
    const { store, holder, logger } = this.deps;
    if (this.busy || holder.switchedToNext) return;
    if (!store.writable) {
      if (!this.warnedReadOnly) {
        this.warnedReadOnly = true;
        logger.log(
          'warn',
          'credentials',
          'A credential rotation was requested but this credential store is read only; an admin can rotate it immediately instead',
        );
      }
      return;
    }
    this.busy = true;
    try {
      if (!holder.rotating) {
        const secret = newCredentialSecret(this.random);
        const stored = { agentId: holder.get()?.agentId ?? '', secret };
        if (stored.agentId === '') return;
        // Saved BEFORE its hash leaves this process: a crash after registration must not lose the secret.
        await store.writeNext(stored);
        holder.setNext(stored);
      }
      await this.register();
    } catch (error) {
      logger.log(
        'warn',
        'credentials',
        'The credential rotation failed and will be retried',
        {
          error: error instanceof Error ? error.message : 'unknown error',
        },
      );
    } finally {
      this.busy = false;
    }
  }

  private async register(): Promise<void> {
    const { store, holder, logger, poster } = this.deps;
    const pending = holder.peekNext()?.secret.reveal();
    if (pending === undefined) return;
    const outcome = await poster.post(
      rotateOwnCredentialContract.path,
      JSON.stringify({ new_credential_hash: sha256Hex(pending) }),
      rotateOwnCredentialResponseSchema,
    );
    switch (outcome.kind) {
      case 'success':
        holder.switchToNext();
        logger.log(
          'info',
          'credentials',
          'The new credential is registered and now in use',
          {
            valid_until: outcome.data.rotation_expires_at,
          },
        );
        return;
      case 'rejected':
      case 'retry':
        // A 409 is a recognized, non-retryable answer; for DATA the classifier treats it as a retry, so the code is
        // what tells "nobody asked (any more)" from a transient failure.
        if (outcome.code === 'rotation_not_requested') {
          // Nobody asked (any more): forget the pending credential.
          await store.discardNext();
          holder.discardNext();
          logger.log(
            'info',
            'credentials',
            'The rotation is no longer requested; the pending credential was discarded',
          );
          return;
        }
        logger.log(
          'warn',
          'credentials',
          'The credential registration did not complete',
          {
            result: outcome.kind,
            code: outcome.code ?? null,
          },
        );
        return;
      default:
        // Paused or revoked: the pending credential stays; the next heartbeat asks again.
        logger.log(
          'warn',
          'credentials',
          'The credential registration did not complete',
          {
            result: outcome.kind,
          },
        );
    }
  }

  /**
   * Wraps a transport so the rotation sees the outcome of every request: the first success with the new credential
   * promotes it; a refusal of the new credential falls back; a refusal of the old one is retried once with the new.
   */
  decorate(inner: Poster): Poster {
    const { store, holder, logger } = this.deps;
    return {
      post: async <T>(
        path: string,
        bodyText: string,
        schema: import('zod').ZodType<T>,
        options?: PostOptions,
      ): Promise<TransportOutcome<T>> => {
        const usedNext = holder.switchedToNext;
        let outcome = await inner.post(path, bodyText, schema, options);
        if (usedNext) {
          if (outcome.kind === 'success') {
            await store.promoteNext();
            holder.promote();
            logger.log(
              'info',
              'credentials',
              'The credential rotation is complete',
            );
          } else if (
            outcome.kind === 'paused' &&
            outcome.reason === 'credential_invalid'
          ) {
            holder.fallBack();
            logger.log(
              'warn',
              'credentials',
              'The server refused the new credential; the old one is used again until the next rotation request',
            );
          }
          return outcome;
        }
        if (
          outcome.kind === 'paused' &&
          outcome.reason === 'credential_invalid' &&
          holder.rotating
        ) {
          // Step 6: the server may have promoted the pending credential before this process saw it.
          holder.switchToNext();
          outcome = await inner.post(path, bodyText, schema, options);
          if (outcome.kind === 'success') {
            await store.promoteNext();
            holder.promote();
            logger.log(
              'info',
              'credentials',
              'The pending credential was already in force and is now the credential',
            );
          } else {
            holder.fallBack();
          }
        }
        return outcome;
      },
    };
  }
}

// Where the agent keeps its credential (E6-8, docs/security/enrollment-credentials-design.md section 4.4).
//
// The credential is a secret that proves this installation to the API. It lives only in an OS-protected place:
// a file that only the service user can read (Linux), a systemd credential or a Docker secret (read only), or a
// DPAPI-protected file (Windows). It is never in the config file, the environment, a log line or the queue, and
// the agent refuses to start rather than fall back to a place others can read.
//
// A store has two slots. `current` is the credential in use. `next` exists only during a rotation (E6-6): the
// agent generated a new secret, saved it here FIRST, and registered its hash with the server; once the server has
// promoted it the agent makes it `current` and forgets the old one.
import { SecretString } from '../transport/credentials.js';

/** The pieces of an agent credential. `agentId` is the authentication identity, never the machine identity. */
export interface StoredCredential {
  readonly agentId: string;
  readonly secret: SecretString;
}

export type CredentialStoreErrorCode =
  /** The store or its directory can be read by others (or is owned by someone else): refused. */
  | 'insecure_permissions'
  /** The content is not a credential this agent wrote. */
  | 'corrupt'
  /** The platform facility (DPAPI, a restricted directory) could not be used: refused, never a plain file. */
  | 'unavailable'
  /** The store is read only (a systemd credential or a Docker secret). */
  | 'read_only';

/** A store failure. The message may name a file but never holds any part of a credential. */
export class CredentialStoreError extends Error {
  constructor(
    readonly code: CredentialStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CredentialStoreError';
  }
}

export interface CredentialStore {
  /** Which mechanism this is, for logs and diagnostics ("file", "systemd", "docker-secret", "dpapi"). */
  readonly kind: string;
  /** False for a read-only mount: the credential cannot be rotated by the agent (an admin uses M6 instead). */
  readonly writable: boolean;
  /** The credential in use, or null when the agent is not enrolled. Throws `CredentialStoreError` when unsafe. */
  readCurrent(): Promise<StoredCredential | null>;
  /** The pending credential of a rotation, or null. */
  readNext(): Promise<StoredCredential | null>;
  /** Replaces the current credential (enrollment). Atomic: a crash leaves the old one or the new one. */
  writeCurrent(credential: StoredCredential): Promise<void>;
  /** Saves the pending credential of a rotation. Must complete BEFORE its hash is sent to the server. */
  writeNext(credential: StoredCredential): Promise<void>;
  /** Makes the pending credential the current one and removes it from the pending slot. */
  promoteNext(): Promise<void>;
  /** Forgets the pending credential (the rotation expired or failed). */
  discardNext(): Promise<void>;
}

const CREDENTIAL_SHAPE = /^smdc_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCredentialShape(value: string): boolean {
  return CREDENTIAL_SHAPE.test(value);
}

export function isAgentId(value: string): boolean {
  return UUID.test(value);
}

/** The bytes written to a store: `{ v, agent_id, credential }`. Only stores call this. */
export function serializeCredential(credential: StoredCredential): string {
  return JSON.stringify({
    v: 1,
    agent_id: credential.agentId,
    credential: credential.secret.reveal(),
  });
}

/** Parses what `serializeCredential` wrote. Throws `corrupt` for anything else, without echoing it. */
export function parseCredential(text: string, where: string): StoredCredential {
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    throw new CredentialStoreError(
      'corrupt',
      `${where} is not a credential file`,
    );
  }
  const record = json as {
    v?: unknown;
    agent_id?: unknown;
    credential?: unknown;
  } | null;
  if (
    record === null ||
    typeof record !== 'object' ||
    record.v !== 1 ||
    typeof record.agent_id !== 'string' ||
    !isAgentId(record.agent_id) ||
    typeof record.credential !== 'string' ||
    !isCredentialShape(record.credential)
  ) {
    throw new CredentialStoreError(
      'corrupt',
      `${where} is not a credential file`,
    );
  }
  return {
    agentId: record.agent_id.toLowerCase(),
    secret: new SecretString(record.credential),
  };
}

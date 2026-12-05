// The `enroll` command (E6-9): turns a one-time token into a stored credential, once, and only then lets the agent
// start collecting (docs/agent/queue-transport-design.md; collection never starts without a credential).
//
//   1. detect the primary IPv4 (E4-6); without one there is nothing to claim
//   2. refuse when this host already holds a credential (unless the operator says to replace it)
//   3. POST /api/v1/agent/enroll without any credential: the token travels in the body, over verified TLS
//   4. STORE the credential first, then report success. If the server issued a credential that could not be stored,
//      the operator is told exactly what to do (the credential is non-recoverable: revoke the agent, new token)
// The token and the credential are never printed, logged or kept: only SecretString wrappers hold them, and the
// output of this command is fixed text plus the (non-secret) agent id and machine IP.
import { enrollContract, enrollResponseSchema } from '@smd/api-contracts';
import { arch, hostname, totalmem } from 'node:os';
import { availableParallelism } from 'node:os';
import { SecretString } from '../transport/credentials.js';
import type { AnonymousPoster } from '../transport/client.js';
import { CredentialStoreError } from '../credentials/types.js';
import type { CredentialStore } from '../credentials/types.js';
import { TokenInputError } from './token-input.js';

export interface EnrollDeps {
  readonly poster: AnonymousPoster;
  readonly store: CredentialStore;
  /** Reads the token (prompt, file or stdin); it is the only place the token exists. */
  readonly readToken: () => Promise<SecretString>;
  /** The primary IPv4 (E4-6), or why there is none. */
  readonly detectIp: () => Promise<
    | { readonly ok: true; readonly ipv4: string }
    | { readonly ok: false; readonly reason: string }
  >;
  readonly agentVersion: string;
  readonly osFamily: 'windows' | 'linux';
  /** Replace an existing credential (a reinstall with a new token). */
  readonly replace?: boolean;
  /** Host details for the machine record (display only, never a key). */
  readonly host?: () => Record<string, string | number | boolean>;
  /** Output of the command; fixed text only. */
  readonly out: (line: string) => void;
}

export type EnrollExit = 0 | 1 | 2 | 3;

const SAFE_HOST_KEYS = [
  'hostname',
  'arch',
  'cpu_logical_cores',
  'ram_total_bytes',
] as const;

/** Display metadata from the operating system. Nothing here can identify the machine in the API. */
export function defaultHost(): Record<string, string | number | boolean> {
  return {
    hostname: hostname().slice(0, 253),
    arch: arch().slice(0, 32),
    cpu_logical_cores: Math.max(1, availableParallelism()),
    ram_total_bytes: Math.max(1, Math.floor(totalmem())),
  };
}

const MESSAGES = {
  enrollment_token_invalid:
    'The server does not know this token. Check that it was copied completely, or ask an admin for a new one.',
  enrollment_token_used:
    'This token was already used. Ask an admin for a new token (and revoke the old agent if this is a reinstall).',
  enrollment_token_expired:
    'This token has expired or was revoked. Ask an admin for a new token.',
  ip_not_allowed:
    'This machine address is outside the network the token is bound to. Ask an admin for a token for the right network.',
  ip_already_claimed:
    'Another active agent already holds this machine address. An admin must revoke that agent first.',
} as const;

/** Runs the enrollment. Returns the exit code: 0 enrolled, 1 failed, 2 not attempted (nothing to do), 3 stored nothing. */
export async function runEnroll(deps: EnrollDeps): Promise<EnrollExit> {
  const { out } = deps;

  let existing;
  try {
    existing = await deps.store.readCurrent();
  } catch (error) {
    if (error instanceof CredentialStoreError) {
      out(`The credential store is not usable: ${error.message}`);
      return 1;
    }
    throw error;
  }
  if (existing !== null && deps.replace !== true) {
    out(
      'This machine already has a credential. To enroll it again with a new token, run the command with --replace.',
    );
    return 2;
  }

  const detected = await deps
    .detectIp()
    .catch(() => ({ ok: false as const, reason: 'detection failed' }));
  if (!detected.ok) {
    out(
      `No primary IPv4 address was found (${detected.reason}). The agent needs one to enroll.`,
    );
    return 1;
  }

  const hostInfo = (deps.host ?? defaultHost)();
  const host: Record<string, string | number | boolean> = {};
  for (const key of SAFE_HOST_KEYS) {
    const value = hostInfo[key];
    if (value !== undefined) host[key] = value;
  }
  let body: string;
  try {
    // The token exists only inside this block: it goes into the request body and nowhere else, and nothing keeps
    // the wrapper once the block is left.
    const token = await deps.readToken();
    body = JSON.stringify({
      enrollment_token: token.reveal(),
      reported_ip: detected.ipv4,
      agent_version: deps.agentVersion,
      os_family: deps.osFamily,
      ...host,
    });
  } catch (error) {
    if (error instanceof TokenInputError) {
      out(error.message);
      return 1;
    }
    throw error;
  }

  const outcome = await deps.poster.postAnonymous(
    enrollContract.path,
    body,
    enrollResponseSchema,
  );

  switch (outcome.kind) {
    case 'success': {
      const issued = outcome.data;
      try {
        await deps.store.writeCurrent({
          agentId: issued.agent_id,
          secret: new SecretString(issued.credential),
        });
      } catch (error) {
        // The server has issued a credential that exists nowhere else. It is lost: say how to recover.
        out(
          `Enrollment reached the server (agent ${issued.agent_id}) but the credential could not be stored: ${
            error instanceof CredentialStoreError
              ? error.message
              : 'the store failed'
          }. The credential cannot be recovered: ask an admin to revoke agent ${issued.agent_id} and issue a new token.`,
        );
        return 3;
      }
      out(
        `Enrolled. Agent ${issued.agent_id} now reports as machine ${issued.machine_ip}.`,
      );
      out(
        'The credential was stored with the protection of this host. Start the agent to begin monitoring.',
      );
      return 0;
    }
    case 'rejected': {
      const known = MESSAGES[outcome.code as keyof typeof MESSAGES];
      out(known ?? `The server refused the enrollment (${outcome.code}).`);
      return 1;
    }
    case 'paused': {
      // ip_not_allowed and ip_already_claimed arrive here: the agent cannot fix them by retrying.
      const known = MESSAGES[outcome.reason as keyof typeof MESSAGES];
      out(known ?? `The server refused the enrollment (${outcome.reason}).`);
      return 1;
    }
    case 'revoked':
      out('The server refused the enrollment.');
      return 1;
    case 'retry': {
      // A recognized, non-retryable answer (a used or expired token) is classified as a retry for DATA, which is
      // right for batches; for enrollment the operator needs the reason, so the code is looked at first.
      const known =
        outcome.code === undefined
          ? undefined
          : MESSAGES[outcome.code as keyof typeof MESSAGES];
      if (known !== undefined) {
        out(known);
        return 1;
      }
      if (
        outcome.code === 'rate_limited' ||
        outcome.reason === 'rate_limited'
      ) {
        const wait =
          outcome.retryAfterMs === undefined
            ? ''
            : ` Try again in ${Math.ceil(outcome.retryAfterMs / 1000)} seconds.`;
        out(`The server is limiting enrollment attempts.${wait}`);
      } else if (outcome.reason === 'tls') {
        out(
          'The connection could not be secured: the server certificate is not trusted by this host. Nothing was sent.',
        );
      } else {
        out(
          `The server could not be reached or answered unexpectedly (${outcome.reason}). Nothing was stored; the token may still be valid.`,
        );
      }
      return 1;
    }
  }
}

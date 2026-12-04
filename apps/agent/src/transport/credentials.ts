// The credential interface of the transport (E5-4). The real store (OS facilities, Docker secrets) is E6-8;
// the transport only ever sees this interface. The secret is wrapped so that logging, JSON and `util.inspect`
// print a placeholder instead of the value (CLAUDE.md section 8).
import { inspect } from 'node:util';

const PLACEHOLDER = '[redacted]';

export class SecretString {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The only way to read the value: used once, to build the Authorization header. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return PLACEHOLDER;
  }

  toJSON(): string {
    return PLACEHOLDER;
  }

  [inspect.custom](): string {
    return PLACEHOLDER;
  }
}

export interface AgentCredentials {
  /** The `agent_id` sent as `X-Agent-Id`. An authentication and audit identity, never the machine identity. */
  readonly agentId: string;
  readonly secret: SecretString;
}

export interface CredentialProvider {
  /** The current credentials, or null when the agent is not enrolled (nothing is sent then). */
  get(): AgentCredentials | null;
}

/** A provider with a fixed value, for tests and for the enrollment flow before the store exists. */
export function staticCredentials(
  agentId: string,
  secret: string,
): CredentialProvider {
  const credentials: AgentCredentials = {
    agentId,
    secret: new SecretString(secret),
  };
  return { get: () => credentials };
}

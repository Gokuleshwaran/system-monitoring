// The credentials the transport uses right now (E6-8, E6-9). The transport asks `get()` for every request, so a
// rotation can switch the credential between two requests without restarting anything. During a rotation the agent
// first KEEPS using the current credential, registers the new one's hash, then switches to the new one; after the
// server has promoted it (its first successful request) the holder makes it the current one. If the server answers
// `credential_invalid` while the new one is in use, the agent falls back once to the old one (the rotation may not
// have been registered) and the next rotation attempt starts over.
import { SecretString } from '../transport/credentials.js';
import type {
  AgentCredentials,
  CredentialProvider,
} from '../transport/credentials.js';
import type { StoredCredential } from './types.js';

export function toAgentCredentials(stored: StoredCredential): AgentCredentials {
  return { agentId: stored.agentId, secret: stored.secret };
}

export class CredentialHolder implements CredentialProvider {
  private current: AgentCredentials | null;
  private next: AgentCredentials | null = null;
  private usingNext = false;

  constructor(initial: StoredCredential | null) {
    this.current = initial === null ? null : toAgentCredentials(initial);
  }

  get(): AgentCredentials | null {
    return this.usingNext && this.next !== null ? this.next : this.current;
  }

  /** True when an enrollment (or a recovered store) put a credential here. */
  get enrolled(): boolean {
    return this.current !== null;
  }

  get rotating(): boolean {
    return this.next !== null;
  }

  /** The pending credential, without using it (to register its hash). */
  peekNext(): AgentCredentials | null {
    return this.next;
  }

  get switchedToNext(): boolean {
    return this.usingNext;
  }

  setCurrent(stored: StoredCredential): void {
    this.current = toAgentCredentials(stored);
    this.next = null;
    this.usingNext = false;
  }

  /** A pending credential exists (saved to the store first); it is not used yet. */
  setNext(stored: StoredCredential): void {
    this.next = toAgentCredentials(stored);
    this.usingNext = false;
  }

  /** From now on requests carry the pending credential. */
  switchToNext(): void {
    if (this.next === null) throw new Error('There is no pending credential');
    this.usingNext = true;
  }

  /** Back to the old credential (the pending one was refused). The pending credential stays for a retry. */
  fallBack(): void {
    this.usingNext = false;
  }

  /** The pending credential is now the credential: the old one is forgotten. */
  promote(): void {
    if (this.next === null) return;
    this.current = this.next;
    this.next = null;
    this.usingNext = false;
  }

  discardNext(): void {
    this.next = null;
    this.usingNext = false;
  }
}

/** A fresh secret for a rotation, in the shape the API accepts. The agent generates it: the server never does. */
export function newCredentialSecret(
  random: (bytes: number) => Buffer,
): SecretString {
  return new SecretString(`smdc_${random(32).toString('base64url')}`);
}

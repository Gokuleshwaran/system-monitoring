// Who the agent is, as far as the queue is concerned (E5-8, docs/agent/queue-transport-design.md section 9):
//  - Nothing is collected or queued until the agent holds a credential AND a verified IP (a heartbeat has
//    succeeded once; the IP the server answered with is stored in the queue's `meta`, so a restart during an
//    outage collects at once).
//  - Collected samples are tagged with the IP detected at collection time (the verified IP until detection
//    says otherwise); delivery uses the verified IP only. When they differ, new batches wait for a heartbeat to
//    re-associate the agent, and batches of the old IP are held, never rewritten (option C).
import type { CredentialProvider } from '../transport/index.js';
import type { QueueStore } from '../queue/index.js';

export const META_VERIFIED_IP = 'verified_ip';

export class AgentIdentity {
  private verified: string | null;
  private detected: string | null = null;

  constructor(
    private readonly store: QueueStore,
    private readonly credentials: CredentialProvider,
  ) {
    this.verified = store.getMeta(META_VERIFIED_IP);
  }

  get verifiedIp(): string | null {
    return this.verified;
  }

  /** A heartbeat succeeded: the server's `machine_ip` is now the verified association. */
  setVerified(ip: string): void {
    if (this.verified === ip) return;
    this.verified = ip;
    this.store.setMeta(META_VERIFIED_IP, ip);
  }

  /** The IP seen on the host right now (null when detection failed; the last good value is kept). */
  setDetected(ip: string | null): void {
    if (ip !== null) this.detected = ip;
  }

  /** The IP to send data under. Null until enrolled and verified. */
  deliveryIp(): string | null {
    return this.credentials.get() === null ? null : this.verified;
  }

  /** The IP to tag new samples with. Null until enrolled and verified (nothing is collected then). */
  collectionIp(): string | null {
    if (this.credentials.get() === null || this.verified === null) return null;
    return this.detected ?? this.verified;
  }
}

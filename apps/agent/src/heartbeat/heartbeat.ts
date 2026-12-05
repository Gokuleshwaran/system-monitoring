// The heartbeat sender (E5-8): every `intervals_s.heartbeat` seconds (plus or minus 10%, so agents do not
// beat in step) it tells the API the agent is alive and which IP it sees, reports queue state and
// capabilities, and receives the configuration. Heartbeats are never queued: a failed one is simply replaced
// by the next. The server's answer is the only thing that makes an IP "verified".
import {
  heartbeatContract,
  heartbeatRequestSchema,
  heartbeatResponseSchema,
  estimateClockSkewMs,
} from '@smd/api-contracts';
import type { Capabilities, HeartbeatRequest } from '@smd/api-contracts';
import type { LiveConfig } from '../config/live-config.js';
import type { Logger } from '../logging/types.js';
import type { PrimaryIp } from '../network/primary-ip.js';
import type { QueueStore } from '../queue/index.js';
import type { PauseReason, Poster } from '../transport/index.js';
import type { AgentIdentity } from './identity.js';

export const HEARTBEAT_JITTER = 0.1;

/** The delay to the next heartbeat: the interval with up to 10% jitter either way. */
export function heartbeatDelayMs(
  intervalSeconds: number,
  random: () => number = Math.random,
): number {
  const base = intervalSeconds * 1000;
  return Math.round(
    base * (1 - HEARTBEAT_JITTER + random() * 2 * HEARTBEAT_JITTER),
  );
}

export type HeartbeatResult =
  | {
      readonly kind: 'ok';
      readonly ipChanged: boolean;
      readonly configChanged: readonly string[];
      readonly requiredAction: 'none' | 're_enroll';
    }
  | { readonly kind: 'no_ip' }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'paused'; readonly reason: PauseReason }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'invalid_request' };

export interface HeartbeatDeps {
  readonly poster: Poster;
  readonly store: QueueStore;
  readonly config: LiveConfig;
  readonly identity: AgentIdentity;
  /** Detects the primary IPv4 now. */
  readonly detectIp: () => Promise<PrimaryIp>;
  readonly capabilities: () => Capabilities;
  /** Host details; sent when they change. */
  readonly system?: () => HeartbeatRequest['system'];
  readonly agentVersion: string;
  readonly logger: Logger;
  readonly now?: () => Date;
  /** Aborted at shutdown to abandon a heartbeat in flight. */
  readonly signal?: AbortSignal;
  /** Process uptime in seconds. */
  readonly uptimeSeconds?: () => number;
  readonly random?: () => number;
  /** The server delivered the configuration; the scheduler re-reads its intervals here. */
  readonly onConfigApplied?: (changed: readonly string[]) => void;
  readonly onReEnroll?: () => void;
  /** An admin asked for a credential rotation (E6-6): the agent generates a new secret and registers its hash. */
  readonly onRotateRequested?: () => void;
  readonly onRevoked?: () => void;
  readonly onPaused?: (reason: PauseReason) => void;
  /** Called with every successful answer's clock readings (E5-9). */
  readonly onClockReading?: (reading: {
    readonly skewMs: number | null;
    readonly serverTime: string;
    readonly sentAt: string;
    readonly receivedAt: Date;
  }) => void;
}

export class HeartbeatSender {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private failures = 0;
  private lastSystemSent: string | null = null;
  private requiredAction: 'none' | 're_enroll' = 'none';
  private readonly now: () => Date;
  private readonly uptime: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: HeartbeatDeps) {
    this.now = deps.now ?? (() => new Date());
    this.uptime = deps.uptimeSeconds ?? (() => process.uptime());
    this.random = deps.random ?? Math.random;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }

  /** Sends one heartbeat. Never throws. */
  async beat(): Promise<HeartbeatResult> {
    const { deps } = this;
    const detected = await deps
      .detectIp()
      .catch(() => ({ ok: false as const }));
    const ip = detected.ok ? detected.ipv4 : deps.identity.verifiedIp;
    if (detected.ok) deps.identity.setDetected(detected.ipv4);
    if (ip === null || ip === undefined) return { kind: 'no_ip' };

    const stats = deps.store.stats();
    const sentAt = this.now();
    const system = deps.system?.();
    const systemKey = system === undefined ? null : JSON.stringify(system);
    const includeSystem =
      systemKey !== null && systemKey !== this.lastSystemSent;
    const request = {
      reported_ip: ip,
      agent_version: deps.agentVersion,
      uptime_seconds: Math.max(0, Math.floor(this.uptime())),
      sent_at: sentAt.toISOString(),
      config_version: deps.config.version,
      queue: {
        depth_batches: stats.batchCount,
        size_bytes: stats.sizeBytes,
        oldest_sample_at:
          stats.oldestSampleTime === null
            ? null
            : new Date(stats.oldestSampleTime).toISOString(),
        dropped_samples_total: stats.droppedSamplesTotal,
      },
      capabilities: deps.capabilities(),
      ...(includeSystem && system !== undefined ? { system } : {}),
    };
    const valid = heartbeatRequestSchema.safeParse(request);
    if (!valid.success) {
      deps.logger.log(
        'error',
        'heartbeat',
        'The heartbeat request was not valid and was not sent',
        {
          fields: valid.error.issues
            .slice(0, 5)
            .map((issue) => issue.path.join('.')),
        },
      );
      return { kind: 'invalid_request' };
    }

    const outcome = await deps.poster.post(
      heartbeatContract.path,
      JSON.stringify(request),
      heartbeatResponseSchema,
      deps.signal === undefined ? {} : { signal: deps.signal },
    );
    switch (outcome.kind) {
      case 'success': {
        const answer = outcome.data;
        const receivedAt = this.now();
        if (this.failures >= 3) {
          deps.logger.log('info', 'heartbeat', 'Heartbeat recovered', {
            failures_before_recovery: this.failures,
          });
        }
        this.failures = 0;
        if (includeSystem) this.lastSystemSent = systemKey;
        deps.identity.setVerified(answer.machine_ip);
        if (answer.ip_changed) {
          deps.logger.log(
            'warn',
            'heartbeat',
            'The server re-associated this agent with a new IP',
            {
              machine_ip: answer.machine_ip,
            },
          );
        }
        let configChanged: string[] = [];
        if (answer.config !== undefined) {
          configChanged = deps.config.apply(
            answer.config,
            answer.config_version,
          );
          if (configChanged.length > 0) {
            deps.logger.log(
              'info',
              'heartbeat',
              'Configuration updated by the server',
              {
                config_version: answer.config_version,
                changed: configChanged,
              },
            );
            deps.onConfigApplied?.(configChanged);
          }
        }
        if (
          answer.required_action === 're_enroll' &&
          this.requiredAction !== 're_enroll'
        ) {
          deps.logger.log(
            'error',
            'heartbeat',
            'The server asks this agent to enroll again',
            {},
          );
          deps.onReEnroll?.();
        }
        this.requiredAction = answer.required_action;
        if (answer.rotate_credential === true) deps.onRotateRequested?.();
        deps.onClockReading?.({
          skewMs: estimateClockSkewMs({
            sentAt: sentAt.toISOString(),
            receivedAt,
            serverTime: answer.server_time,
          }),
          serverTime: answer.server_time,
          sentAt: sentAt.toISOString(),
          receivedAt,
        });
        return {
          kind: 'ok',
          ipChanged: answer.ip_changed,
          configChanged,
          requiredAction: answer.required_action,
        };
      }
      case 'revoked':
        deps.logger.log('error', 'heartbeat', 'The credential was revoked', {});
        deps.onRevoked?.();
        return { kind: 'revoked' };
      case 'paused':
        deps.onPaused?.(outcome.reason);
        return { kind: 'paused', reason: outcome.reason };
      case 'retry':
      case 'rejected': {
        this.failures += 1;
        if (
          this.failures === 1 ||
          this.failures === 3 ||
          /^[13]0+$/.test(String(this.failures))
        ) {
          deps.logger.log('warn', 'heartbeat', 'Heartbeat failed', {
            reason: outcome.kind === 'retry' ? outcome.reason : outcome.code,
            consecutive_failures: this.failures,
          });
        }
        return {
          kind: 'failed',
          reason: outcome.kind === 'retry' ? outcome.reason : outcome.code,
        };
      }
    }
  }

  /** Starts beating: once now, then every interval with jitter. */
  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    const tick = (): void => {
      this.current = this.beat()
        .catch(() => undefined)
        .finally(() => {
          if (!this.stopped) this.schedule(tick);
        });
    };
    tick();
  }

  private schedule(tick: () => void): void {
    this.timer = setTimeout(
      tick,
      heartbeatDelayMs(
        this.deps.config.get().intervals_s.heartbeat,
        this.random,
      ),
    );
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.current;
  }
}

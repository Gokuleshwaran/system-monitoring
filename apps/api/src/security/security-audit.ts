// Audit of attempts (E6-10, E6-12): rate-limit hits, authentication throttling and role denials. They can be very
// frequent, so they are aggregated: the first event of a (kind, source) is written at once; further events inside the
// next minute are only counted and written as ONE row carrying the count when the minute is over. An attacker can
// therefore not fill the audit table, and the admin still sees how much happened. A failure to write is logged (kind
// only) and never changes the response: these rows describe attempts, not state changes (those fail closed inside
// their own database transaction).
import type { Logger } from 'pino';

export type SecurityEventKind =
  | 'auth.throttled'
  | 'enrollment.throttled'
  | 'agent.rate_limited'
  | 'authz.denied';

export interface SecurityEvent {
  readonly kind: SecurityEventKind;
  readonly sourceIp: string | null;
  readonly agentId: string | null;
  readonly userId: string | null;
  readonly count: number;
  readonly requestId: string | null;
}

export interface SecurityEventSink {
  record(event: SecurityEvent): Promise<void>;
}

export interface SecurityAudit {
  note(
    kind: SecurityEventKind,
    context: {
      sourceIp?: string | undefined;
      agentId?: string | undefined;
      userId?: string | undefined;
      requestId?: string | undefined;
    },
  ): void;
  /** Writes the counts of windows that have ended (called on a timer and at shutdown). */
  flush(): Promise<void>;
}

interface State {
  windowEnd: number;
  pending: number;
  context: SecurityEvent;
}

export function createSecurityAudit(options: {
  readonly sink: SecurityEventSink;
  readonly logger: Pick<Logger, 'warn'>;
  readonly windowMs?: number;
  readonly maxKeys?: number;
  readonly now?: () => number;
}): SecurityAudit {
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 10_000;
  const now = options.now ?? Date.now;
  const states = new Map<string, State>();

  const emit = async (event: SecurityEvent): Promise<void> => {
    try {
      await options.sink.record(event);
    } catch {
      options.logger.warn({ kind: event.kind }, 'security event not written');
    }
  };

  return {
    note(kind, context) {
      const at = now();
      const key = `${kind}|${context.userId ?? context.agentId ?? ''}|${context.sourceIp ?? ''}`;
      const base: SecurityEvent = {
        kind,
        sourceIp: context.sourceIp ?? null,
        agentId: context.agentId ?? null,
        userId: context.userId ?? null,
        count: 1,
        requestId: context.requestId ?? null,
      };
      const state = states.get(key);
      if (state === undefined || at >= state.windowEnd) {
        const carried = state?.pending ?? 0;
        states.delete(key);
        if (states.size >= maxKeys) {
          const oldest = states.keys().next();
          if (oldest.done !== true) states.delete(oldest.value);
        }
        states.set(key, {
          windowEnd: at + windowMs,
          pending: 0,
          context: base,
        });
        void emit({ ...base, count: 1 + carried });
        return;
      }
      state.pending += 1;
    },

    async flush() {
      const at = now();
      const due: SecurityEvent[] = [];
      for (const [key, state] of states) {
        if (at < state.windowEnd) continue;
        if (state.pending > 0)
          due.push({ ...state.context, count: state.pending });
        states.delete(key);
      }
      for (const event of due) await emit(event);
    },
  };
}

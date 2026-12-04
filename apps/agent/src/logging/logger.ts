// The structured logger (E4-4): one JSON object per line with a UTC timestamp, level, component and message;
// credentials redacted; identical lines rate-limited so a failing collector cannot flood the log.
import { redactText, redactValue } from './redact.js';
import type { LogFields, LogLevel, Logger } from './types.js';

const ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};
const RESERVED = new Set(['time', 'level', 'component', 'message']);

/**
 * Components whose lines differ by their details: a collector failure at count 1, 3 and 10, or an address
 * change from A to B and then to C, are separate events and must not be collapsed into one. Other components
 * (the scheduler's skipped-run counter, for example) repeat with changing numbers and are still collapsed.
 */
const DETAIL_KEYED = new Set(['collector', 'network']);

function detailKey(component: string, fields: LogFields | undefined): string {
  if (!DETAIL_KEYED.has(component) || fields === undefined) return '';
  try {
    return JSON.stringify(fields);
  } catch {
    return '';
  }
}
export const DEFAULT_REPEAT_WINDOW_MS = 60_000;

export interface LoggerOptions {
  readonly level?: LogLevel;
  /** Receives one finished JSON line (without a trailing newline). */
  readonly write: (line: string) => void;
  readonly now?: () => Date;
  /** Identical level+component+message lines inside this window are suppressed and counted. 0 disables it. */
  readonly repeatWindowMs?: number;
}

export interface AgentLogger extends Logger {
  /** Writes a summary line for any suppressed repeats. Call on shutdown. */
  close(): void;
}

interface RepeatState {
  lastWrittenAt: number;
  suppressed: number;
}

export function createLogger(options: LoggerOptions): AgentLogger {
  const threshold = ORDER[options.level ?? 'info'];
  const now = options.now ?? (() => new Date());
  const windowMs = options.repeatWindowMs ?? DEFAULT_REPEAT_WINDOW_MS;
  const repeats = new Map<string, RepeatState>();

  function emit(
    level: LogLevel,
    component: string,
    message: string,
    fields: LogFields | undefined,
    at: Date,
  ): void {
    const line: Record<string, unknown> = {
      time: at.toISOString(),
      level,
      component: redactText(component),
      message: redactText(message),
    };
    const safe = fields === undefined ? {} : redactValue(fields);
    if (typeof safe === 'object' && safe !== null) {
      for (const [key, value] of Object.entries(safe)) {
        line[RESERVED.has(key) ? `field_${key}` : key] = value;
      }
    }
    options.write(JSON.stringify(line));
  }

  return {
    log(level, component, message, fields) {
      if (ORDER[level] < threshold) return;
      const at = now();
      if (windowMs > 0) {
        // Lines with different details are different events (failure counts, old and new addresses), so the
        // fields are part of the key; only truly identical lines are collapsed.
        const key = `${level}\u0000${component}\u0000${message}\u0000${detailKey(component, fields)}`;
        const state = repeats.get(key);
        if (state && at.getTime() - state.lastWrittenAt < windowMs) {
          state.suppressed += 1;
          return;
        }
        const suppressed = state?.suppressed ?? 0;
        repeats.set(key, { lastWrittenAt: at.getTime(), suppressed: 0 });
        emit(
          level,
          component,
          message,
          suppressed > 0
            ? { ...fields, repeats_suppressed: suppressed }
            : fields,
          at,
        );
        return;
      }
      emit(level, component, message, fields, at);
    },
    close() {
      const at = now();
      for (const [key, state] of repeats) {
        if (state.suppressed === 0) continue;
        const [level, component, message] = key.split('\u0000') as [
          LogLevel,
          string,
          string,
        ];
        emit(
          level,
          component,
          message,
          { repeats_suppressed: state.suppressed },
          at,
        );
        state.suppressed = 0;
      }
    },
  };
}

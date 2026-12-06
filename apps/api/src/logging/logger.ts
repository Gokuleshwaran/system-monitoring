// Structured JSON logging with redaction (E7-2, CLAUDE.md section 8). Every field and every message passes through
// the shared redaction, so a credential, token or Authorization value never reaches a log, whether it arrives as a
// field, inside an error message or in free text. Logs go to standard output (the container's log stream).
import { redactText, redactValue } from '@smd/shared-types';
import pino from 'pino';
import type { DestinationStream, Logger as PinoLogger } from 'pino';

export type Logger = PinoLogger;

export interface LoggerOptions {
  readonly level?: string;
  /** The `service` field of every line: `smd-api` (default) or `smd-worker`. */
  readonly service?: string;
  /** Where lines go; standard output by default. */
  readonly destination?: DestinationStream;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return pino(
    {
      level: options.level ?? 'info',
      base: { service: options.service ?? 'smd-api' },
      timestamp: pino.stdTimeFunctions.isoTime,
      // Never serialize an error with its stack (host paths): only name and message, redacted.
      serializers: { err: (error: unknown) => redactValue(error) },
      formatters: {
        // Fields: credential-named keys and credential-shaped values are replaced, errors lose their stack.
        log: (object) => redactValue(object) as Record<string, unknown>,
      },
      hooks: {
        // Messages: credential-shaped fragments are replaced.
        logMethod(args, method) {
          const first = args[0];
          if (typeof first === 'string') {
            args[0] = redactText(first);
          } else if (typeof args[1] === 'string') {
            args[1] = redactText(args[1]);
          }
          return method.apply(this, args as Parameters<typeof method>);
        },
      },
    },
    options.destination,
  );
}

/** A logger that collects its lines as parsed objects, for tests. */
export function createCapturingLogger(level = 'debug'): {
  logger: Logger;
  lines: Array<Record<string, unknown>>;
} {
  const lines: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    level,
    destination: {
      write(chunk: string) {
        lines.push(JSON.parse(chunk) as Record<string, unknown>);
      },
    },
  });
  return { logger, lines };
}

export const silentLogger = (): Logger => createLogger({ level: 'silent' });

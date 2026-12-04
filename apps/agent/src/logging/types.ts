// The logging interface the rest of the agent depends on (E4-2). The structured, redacting, rotating
// implementation arrives in E4-4; until then `noopLogger` and the fallback in `main.ts` are used.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Extra fields of a log line. Never put credentials, tokens, paths or command lines here. */
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  log(
    level: LogLevel,
    component: string,
    message: string,
    fields?: LogFields,
  ): void;
}

export const noopLogger: Logger = { log: () => undefined };

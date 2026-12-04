import type { LogEnv } from '../config/env.js';
import { createLogger } from './logger.js';
import type { AgentLogger } from './logger.js';
import { createRotatingFileWriter } from './rotating-file.js';

export * from './types.js';
export { createLogger } from './logger.js';
export type { AgentLogger } from './logger.js';

export interface AgentLoggerSetup {
  readonly logger: AgentLogger;
  /** The most storage the log file can use, or 0 when no file is written. */
  readonly capBytes: number;
}

/**
 * The agent's logger: JSON lines to standard error and, when `AGENT_LOG_DIR` is set, to a rotating file.
 * `fileLogging: false` (the diagnostics command) never creates or writes a file.
 */
export function createAgentLogger(
  env: LogEnv,
  options: { readonly fileLogging?: boolean } = {},
): AgentLoggerSetup {
  const file =
    options.fileLogging !== false && env.AGENT_LOG_DIR
      ? createRotatingFileWriter({
          dir: env.AGENT_LOG_DIR,
          maxFileBytes: env.AGENT_LOG_MAX_FILE_BYTES,
          maxFiles: env.AGENT_LOG_MAX_FILES,
        })
      : undefined;
  const logger = createLogger({
    level: env.LOG_LEVEL,
    write: (line) => {
      process.stderr.write(`${line}\n`);
      file?.write(line);
    },
  });
  return { logger, capBytes: file?.capBytes ?? 0 };
}

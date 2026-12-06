// The start-up use of the host view check (E10-6): real file system readers, the log lines, and the exit. Run for the
// agent and for `enroll` (which registers the machine's IP, the identity key), on Linux only.
import { existsSync } from 'node:fs';
import { readFile, readlink, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import {
  hostViewFromEnv,
  HostViewError,
} from '../collectors/linux/host-view.js';
import type { Logger } from '../logging/types.js';
import {
  assertHostView,
  detectContainer,
  type HostViewCheckDeps,
} from './host-view-check.js';

export function realHostViewDeps(env: NodeJS.ProcessEnv): HostViewCheckDeps {
  return {
    env,
    exists: existsSync,
    readText: (path) => readFile(path, 'utf8'),
    readlink: (path) => readlink(path),
    stat: async (path) => {
      const info = await stat(path);
      return { dev: info.dev, isDirectory: info.isDirectory() };
    },
    hostname,
    pid: process.pid,
  };
}

/** Returns normally when the agent may start; logs and returns `false` when it must not (the caller exits 1). */
export async function checkHostViewAtStart(
  logger: Logger,
  env: NodeJS.ProcessEnv = process.env,
  deps: HostViewCheckDeps = realHostViewDeps(env),
): Promise<boolean> {
  try {
    const view = hostViewFromEnv(env, detectContainer(deps));
    const warnings = await assertHostView(view, deps);
    for (const warning of warnings) logger.log('warn', 'lifecycle', warning);
    return true;
  } catch (error) {
    logger.log(
      'error',
      'lifecycle',
      error instanceof HostViewError
        ? error.message
        : 'The host view could not be checked',
    );
    return false;
  }
}

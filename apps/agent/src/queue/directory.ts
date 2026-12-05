// Where the queue lives (E7-16). `AGENT_QUEUE_DIR` wins; otherwise a per-OS default next to the credential
// store's own directory tree. The directory is created owner-only by `openQueue` (0700 on POSIX; on Windows the
// installer sets the ACL), and the agent refuses to start when it cannot be created or opened.
import { join } from 'node:path';

export const DEFAULT_LINUX_QUEUE_DIRECTORY = '/var/lib/smd-agent/queue';

export function resolveQueueDirectory(
  platform: NodeJS.Platform,
  env: { readonly AGENT_QUEUE_DIR?: string | undefined },
  programData: string | undefined = process.env['ProgramData'],
): string {
  if (env.AGENT_QUEUE_DIR !== undefined && env.AGENT_QUEUE_DIR !== '') {
    return env.AGENT_QUEUE_DIR;
  }
  if (platform === 'win32') {
    return join(programData ?? String.raw`C:\ProgramData`, 'SmdAgent', 'queue');
  }
  return DEFAULT_LINUX_QUEUE_DIRECTORY;
}

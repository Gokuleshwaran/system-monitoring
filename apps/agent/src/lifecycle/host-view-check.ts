// Refuses to start an agent in a container that would report the container instead of the host (E10-6, decision W,
// `CLAUDE.md` section 4). Host and container metrics are never conflated: a misconfiguration is a clear failure at
// start, never wrong numbers. Pure apart from the injected readers, so every rule is a unit test.
import type { HostView } from '../collectors/linux/host-view.js';
import {
  DEFAULT_PROC_ROOT,
  HostViewError,
} from '../collectors/linux/host-view.js';

export interface HostViewCheckDeps {
  readonly env: { readonly AGENT_RUNTIME?: string | undefined };
  readonly exists: (path: string) => boolean;
  readonly readText: (path: string) => Promise<string>;
  readonly readlink: (path: string) => Promise<string>;
  readonly stat: (
    path: string,
  ) => Promise<{ dev: number; isDirectory: boolean }>;
  readonly pid: number;
}

/** A container the agent can tell it is in: our image says so, or Docker or Podman left their marker. */
export function detectContainer(
  deps: Pick<HostViewCheckDeps, 'env' | 'exists'>,
): boolean {
  return (
    deps.env.AGENT_RUNTIME === 'docker' ||
    deps.exists('/.dockerenv') ||
    deps.exists('/run/.containerenv')
  );
}

export interface HostViewReport {
  readonly inContainer: boolean;
  /** Reasons the agent must not start. Empty when it may. */
  readonly problems: string[];
  /** Things that work but limit what is reported. */
  readonly warnings: string[];
}

/** Interface names of a `/proc/net/dev` text, sorted. */
function interfaceNames(text: string): string[] {
  return text
    .split('\n')
    .slice(2)
    .map((line) => line.split(':')[0]?.trim() ?? '')
    .filter((name) => name !== '')
    .sort();
}

/** A PID this small inside a PID namespace of its own is a container's: a host procfs shows a host PID. */
const CONTAINER_PID_LIMIT = 1000;

export async function checkHostView(
  view: HostView,
  deps: HostViewCheckDeps,
): Promise<HostViewReport> {
  const inContainer = detectContainer(deps);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!inContainer) return { inContainer, problems, warnings };

  if (view.procRoot === DEFAULT_PROC_ROOT) {
    problems.push(
      "the agent runs in a container without the host's /proc: mount the host's /proc read-only (for example at /host/proc) and set AGENT_HOST_PROC to it",
    );
    return { inContainer, problems, warnings };
  }

  // 1. The configured root must be the host's procfs, not this container's own.
  try {
    const self = (await deps.readlink(`${view.procRoot}/self`)).trim();
    if (self === String(deps.pid) && deps.pid <= CONTAINER_PID_LIMIT) {
      problems.push(
        `AGENT_HOST_PROC (${view.procRoot}) shows this container's own processes, not the host's: bind-mount the host's /proc there`,
      );
    }
  } catch {
    problems.push(
      `AGENT_HOST_PROC (${view.procRoot}) cannot be read: the host's /proc must be mounted read-only there`,
    );
  }

  // 2. The host network namespace. The host name cannot tell: /proc/sys/kernel/hostname is per UTS namespace, so the
  // host procfs shows the reader's own name. The interfaces can: /proc/<pid>/net is the network namespace of that
  // process, so compare this process's interfaces with those of host PID 1. On a bridge network the host has more
  // (its bridge at least) and the agent would register the bridge address instead of the host's IP (identity rule).
  try {
    const own = interfaceNames(
      await deps.readText(`${view.procRoot}/self/net/dev`),
    );
    const host = interfaceNames(
      await deps.readText(`${view.procRoot}/1/net/dev`),
    );
    if (own.join(',') !== host.join(',')) {
      problems.push(
        `the container is not on the host network namespace (it sees the interfaces ${own.join(', ')}, the host has ${host.join(', ')}): run it with network_mode: host so the real IP is registered`,
      );
    }
  } catch {
    problems.push(
      `the network interfaces of the host cannot be read from ${view.procRoot}/1/net/dev: the host's /proc must be mounted read-only there`,
    );
  }

  // 3. Every volume to report must be a mount from the host, not a path of the container's own file system.
  const rootDev = await deps.stat('/').then(
    (s) => s.dev,
    () => null,
  );
  for (const disk of view.diskPaths ?? []) {
    try {
      const info = await deps.stat(disk.path);
      if (!info.isDirectory) {
        problems.push(`AGENT_DISK_PATHS: ${disk.path} is not a directory`);
      } else if (rootDev !== null && info.dev === rootDev) {
        problems.push(
          `AGENT_DISK_PATHS: ${disk.path} is part of the container's own file system, not a mount of the host's ${disk.name}`,
        );
      }
    } catch {
      problems.push(
        `AGENT_DISK_PATHS: ${disk.path} does not exist: mount the host's ${disk.name} there, read-only`,
      );
    }
  }

  if ((view.diskPaths ?? []).length === 0) {
    warnings.push(
      'AGENT_DISK_PATHS is not set: no disk usage is reported (mount the host paths read-only and list them)',
    );
  }
  if (view.osReleasePath === null) {
    warnings.push(
      'AGENT_HOST_OS_RELEASE is not set: the OS version is not reported',
    );
  }
  return { inContainer, problems, warnings };
}

/** Throws one `HostViewError` naming every problem; returns the warnings. */
export async function assertHostView(
  view: HostView,
  deps: HostViewCheckDeps,
): Promise<readonly string[]> {
  const report = await checkHostView(view, deps);
  if (report.problems.length > 0) {
    throw new HostViewError(
      `The agent would report the container instead of the host:\n${report.problems.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
  return report.warnings;
}

// What the Linux collectors treat as "the host" (E10-5, decision W). Natively that is `/proc` and `/etc/os-release`.
// Inside the Docker agent the host's procfs is bind-mounted read-only at another path (`AGENT_HOST_PROC`, normally
// `/host/proc`), the host's `os-release` file at `AGENT_HOST_OS_RELEASE`, and the volumes to report are the paths the
// admin mounted (`AGENT_DISK_PATHS`). The collectors still read `/proc/...`; this module maps those paths. With none
// of the three variables set and no container, every path maps to itself: today's behavior.
import { readdir } from 'node:fs/promises';
import type { ReadText } from '../values.js';

export const DEFAULT_PROC_ROOT = '/proc';
export const DEFAULT_OS_RELEASE = '/etc/os-release';

export class HostViewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostViewError';
  }
}

/** One volume to report: `name` is what the host calls it (for example `/` or `/data`), `path` where it is mounted here. */
export interface DiskPath {
  readonly name: string;
  readonly path: string;
}

export interface HostView {
  readonly procRoot: string;
  /** The host's os-release file, or null when no OS version may be reported (a container without the host's file). */
  readonly osReleasePath: string | null;
  /** The volumes to report, or null to read the mount table (native). An empty list reports none. */
  readonly diskPaths: readonly DiskPath[] | null;
}

export interface HostViewEnv {
  readonly AGENT_HOST_PROC?: string | undefined;
  readonly AGENT_HOST_OS_RELEASE?: string | undefined;
  readonly AGENT_DISK_PATHS?: string | undefined;
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const SAFE_PATH = /^\/[A-Za-z0-9._\-/]*$/;

function checkedAbsolutePath(name: string, value: string): string {
  const trimmed = value.length > 1 ? value.replace(/\/+$/, '') : value;
  if (
    !SAFE_PATH.test(trimmed) ||
    trimmed.split('/').includes('..') ||
    trimmed.includes('//')
  ) {
    throw new HostViewError(
      `${name} must be a plain absolute path (letters, digits, dot, dash, underscore and slash)`,
    );
  }
  return trimmed;
}

/** Parses `AGENT_DISK_PATHS`: `host-name=container-path` pairs separated by commas, for example `/=/host/fs/root,/data=/host/fs/data`. */
export function parseDiskPaths(text: string): DiskPath[] {
  const out: DiskPath[] = [];
  const seen = new Set<string>();
  for (const part of text.split(',')) {
    const item = part.trim();
    if (item === '') continue;
    const at = item.indexOf('=');
    if (at <= 0) {
      throw new HostViewError(
        'AGENT_DISK_PATHS entries look like host-name=container-path, for example /data=/host/fs/data',
      );
    }
    const name = item.slice(0, at).trim();
    const path = checkedAbsolutePath(
      'AGENT_DISK_PATHS (container path)',
      item.slice(at + 1).trim(),
    );
    if (name.length === 0 || name.length > 128 || hasControlCharacter(name)) {
      throw new HostViewError(
        'AGENT_DISK_PATHS host names must be 1 to 128 printable characters',
      );
    }
    if (seen.has(name)) {
      throw new HostViewError(`AGENT_DISK_PATHS names ${name} twice`);
    }
    seen.add(name);
    out.push({ name, path });
  }
  return out;
}

/**
 * The host view from the environment. `inContainer` makes the safe choice for what is not configured: no OS version
 * (the image's own would be the container's) and no volumes (the container's own mounts would be reported).
 */
export function hostViewFromEnv(
  env: HostViewEnv,
  inContainer: boolean,
): HostView {
  const procRoot =
    env.AGENT_HOST_PROC === undefined || env.AGENT_HOST_PROC === ''
      ? DEFAULT_PROC_ROOT
      : checkedAbsolutePath('AGENT_HOST_PROC', env.AGENT_HOST_PROC);
  const osReleasePath =
    env.AGENT_HOST_OS_RELEASE === undefined || env.AGENT_HOST_OS_RELEASE === ''
      ? inContainer
        ? null
        : DEFAULT_OS_RELEASE
      : checkedAbsolutePath('AGENT_HOST_OS_RELEASE', env.AGENT_HOST_OS_RELEASE);
  const diskPaths =
    env.AGENT_DISK_PATHS === undefined || env.AGENT_DISK_PATHS.trim() === ''
      ? inContainer
        ? []
        : null
      : parseDiskPaths(env.AGENT_DISK_PATHS);
  return { procRoot, osReleasePath, diskPaths };
}

/** Maps a path the collectors ask for (`/proc/...`, `/etc/os-release`) to where the host's copy is. */
export function mapHostPath(view: HostView, path: string): string {
  if (path === DEFAULT_PROC_ROOT || path.startsWith(`${DEFAULT_PROC_ROOT}/`)) {
    return view.procRoot + path.slice(DEFAULT_PROC_ROOT.length);
  }
  if (path === DEFAULT_OS_RELEASE) {
    if (view.osReleasePath === null) {
      // "Not present on this host": the OS version is left out, never taken from the container image.
      throw Object.assign(new Error('no host os-release file configured'), {
        code: 'ENOENT',
      });
    }
    return view.osReleasePath;
  }
  return path;
}

/** A reader that asks the host's copy of the file. */
export function createHostReader(view: HostView, base: ReadText): ReadText {
  return async (path) => base(mapHostPath(view, path));
}

/** Lists the process directories of the host's procfs. */
export function createHostListPids(view: HostView): () => Promise<string[]> {
  return () => readdir(view.procRoot);
}

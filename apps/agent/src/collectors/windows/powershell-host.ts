// One lean, persistent PowerShell process for the Windows queries that have no cheap native source
// (processes, disk I/O, per-interface counters, default route). Spawning PowerShell per cycle was measured at
// 38% of a core; one persistent host is the approved design (docs/agent/collector-approach.md).
//
// Safety: only `HostScript` constants defined in the agent can run (the type has no way to carry caller input),
// there is no shell, calls are serialised, each has a timeout, output is size-capped, and a host that times
// out or dies is killed and replaced on the next call. Scripts are read-only queries.
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { powershellCommand } from '../commands.js';
import type { UnavailableReason } from '../types.js';

/** A fixed query. `body` must be a single line of read-only PowerShell that outputs objects. */
export interface HostScript {
  readonly id: string;
  readonly body: string;
}

export type HostResult =
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false; readonly reason: UnavailableReason };

export type SpawnHost = () => ChildProcessWithoutNullStreams;

const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * Extra time for the FIRST call on a freshly started host: it includes the process start and the engine's load, which
 * took longer than the normal timeout on a loaded machine (a CI runner scanning the new process). A host that has
 * answered once keeps the normal timeout, so a hung query is still cut off at once.
 */
export const DEFAULT_STARTUP_GRACE_MS = 30_000;
const DENIED = '__SMD_DENIED__';
const FAILED = '__SMD_FAILED__';

/** Keeps the host's memory bounded: a fresh host replaces it after this many calls (about 90 MB target). */
export const RECYCLE_AFTER_CALLS = 500;

const defaultSpawn: SpawnHost = () => {
  const command = powershellCommand();
  return spawn(command.executable, [...command.args], {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
};

/** Wraps a script so its output is one JSON line followed by a marker; errors become fixed marker words. */
export function wrapScript(script: HostScript, marker: string): string {
  if (/[\r\n]/.test(script.body)) {
    throw new Error(`Host script ${script.id} must be a single line`);
  }
  return (
    `try { $r = & { ${script.body} }; if ($null -eq $r) { Write-Output 'null' } else { ConvertTo-Json -InputObject $r -Compress -Depth 4 } } ` +
    `catch [System.UnauthorizedAccessException] { Write-Output '${DENIED}' } ` +
    `catch { Write-Output '${FAILED}' }; Write-Output '${marker}'\n`
  );
}

export class PowerShellHost {
  private child: ChildProcessWithoutNullStreams | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private calls = 0;
  private sequence = 0;
  private closed = false;
  /** True once the current host has answered a call. */
  private warm = false;

  constructor(
    private readonly start: SpawnHost = defaultSpawn,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
    private readonly startupGraceMs: number = DEFAULT_STARTUP_GRACE_MS,
  ) {}

  /** Runs a script and parses its JSON output. Calls run one at a time, in order. */
  run(script: HostScript): Promise<HostResult> {
    const result = this.queue.then(() => this.runOnce(script));
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Stops the host. Later calls report an error result. */
  close(): void {
    this.closed = true;
    this.kill();
  }

  private kill(): void {
    const child = this.child;
    this.child = undefined;
    this.warm = false;
    if (child && !child.killed) child.kill();
  }

  private runOnce(script: HostScript): Promise<HostResult> {
    if (this.closed) return Promise.resolve({ ok: false, reason: 'error' });
    if (this.calls >= RECYCLE_AFTER_CALLS) {
      this.kill();
      this.calls = 0;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.child ?? this.spawnHost();
    } catch (error) {
      return Promise.resolve({ ok: false, reason: reasonFor(error) });
    }
    this.calls += 1;
    this.sequence += 1;
    const marker = `__SMD_END_${this.sequence}__`;

    return new Promise<HostResult>((resolve) => {
      let buffer = '';
      let settled = false;
      const finish = (result: HostResult, kill: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.off('exit', onExit);
        child.off('error', onError);
        if (kill) this.kill();
        resolve(result);
      };
      const onData = (chunk: Buffer | string) => {
        buffer += chunk.toString();
        if (buffer.length > MAX_OUTPUT_CHARS) {
          finish({ ok: false, reason: 'error' }, true);
          return;
        }
        const end = buffer.indexOf(marker);
        if (end === -1) return;
        // The host answered, so it is started and loaded: later calls use the normal timeout.
        this.warm = true;
        finish(parseOutput(buffer.slice(0, end)), false);
      };
      const onExit = () => finish({ ok: false, reason: 'error' }, true);
      const onError = (error: Error) =>
        finish({ ok: false, reason: reasonFor(error) }, true);
      const timer = setTimeout(
        () => finish({ ok: false, reason: 'error' }, true),
        this.timeoutMs + (this.warm ? 0 : this.startupGraceMs),
      );
      child.stdout.on('data', onData);
      child.once('exit', onExit);
      child.once('error', onError);
      try {
        child.stdin.write(wrapScript(script, marker));
      } catch {
        finish({ ok: false, reason: 'error' }, true);
      }
    });
  }

  private spawnHost(): ChildProcessWithoutNullStreams {
    const child = this.start();
    // An unexpected exit or a stream error clears the host so the next call starts a new one.
    child.once('exit', () => {
      if (this.child === child) this.child = undefined;
    });
    child.stdin.on('error', () => undefined);
    child.stderr.on('data', () => undefined);
    this.child = child;
    return child;
  }
}

function reasonFor(error: unknown): UnavailableReason {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT') return 'unsupported';
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  return 'error';
}

export function parseOutput(text: string): HostResult {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (last === undefined) return { ok: false, reason: 'error' };
  if (last === DENIED) return { ok: false, reason: 'permission_denied' };
  if (last === FAILED) return { ok: false, reason: 'error' };
  try {
    return { ok: true, json: JSON.parse(last) as unknown };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

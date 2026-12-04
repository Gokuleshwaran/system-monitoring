// The long-lived `nvidia-smi` loop process (E4-13, approved design: loop mode instead of one spawn per 5 s).
// It starts on the first read, keeps the latest complete table, restarts if the tool exits or goes silent, and
// never runs anything but the fixed query from `commands.ts`. If the tool is missing, has no driver, or is
// denied, the state says so and retries are rare (a missing GPU does not change every few seconds).
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import type { Readable } from 'node:stream';
import {
  LINUX_NVIDIA_SMI_PATHS,
  NVIDIA_SMI_ARGS,
  windowsNvidiaSmiPath,
} from '../commands.js';
import type { UnavailableReason } from '../types.js';
import { classifyGpuError, parseGpuLine } from './nvidia-parse.js';
import type { GpuReading } from './nvidia-parse.js';

/** The part of a child process the stream uses (a fake in tests). */
export interface GpuChild {
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(): boolean | void;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}
export type SpawnGpu = (
  executable: string,
  args: readonly string[],
) => GpuChild;

export type GpuState =
  | { readonly status: 'starting' }
  | {
      readonly status: 'ok';
      readonly readings: readonly GpuReading[];
      readonly receivedAtMs: number;
    }
  | { readonly status: 'unavailable'; readonly reason: UnavailableReason };

export interface NvidiaStreamOptions {
  readonly spawn?: SpawnGpu;
  /** The absolute path of nvidia-smi, or null when it is not installed. */
  readonly findExecutable?: () => string | null;
  readonly now?: () => number;
  /** Restart if no table arrives for this long. */
  readonly silenceMs?: number;
  /** Wait before restarting after a failure, doubling up to `maxRetryMs`. */
  readonly retryMs?: number;
  readonly maxRetryMs?: number;
  /** How long to wait for more lines of the same table before publishing it. */
  readonly settleMs?: number;
}

const realSpawn: SpawnGpu = (executable, args) =>
  spawn(executable, [...args], {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export function findNvidiaSmi(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [windowsNvidiaSmiPath()]
      : [...LINUX_NVIDIA_SMI_PATHS];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next fixed location
    }
  }
  return null;
}

export class NvidiaSmiStream {
  private state: GpuState = { status: 'starting' };
  private child: GpuChild | undefined;
  private started = false;
  private stopped = false;
  private pending: GpuReading[] = [];
  private errorText = '';
  private settleTimer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private lastActivityMs = 0;
  private failures = 0;
  private waiters: (() => void)[] = [];

  private readonly spawnGpu: SpawnGpu;
  private readonly findExecutable: () => string | null;
  private readonly now: () => number;
  private readonly silenceMs: number;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly settleMs: number;

  constructor(options: NvidiaStreamOptions = {}) {
    this.spawnGpu = options.spawn ?? realSpawn;
    this.findExecutable = options.findExecutable ?? findNvidiaSmi;
    this.now = options.now ?? Date.now;
    this.silenceMs = options.silenceMs ?? 15_000;
    this.retryMs = options.retryMs ?? 5_000;
    this.maxRetryMs = options.maxRetryMs ?? 300_000;
    this.settleMs = options.settleMs ?? 400;
  }

  /** Starts the process on first use. Safe to call repeatedly. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.launch();
  }

  /** The latest state. A table older than the silence limit counts as an error. */
  current(): GpuState {
    if (
      this.state.status === 'ok' &&
      this.now() - this.state.receivedAtMs > this.silenceMs
    ) {
      return { status: 'unavailable', reason: 'error' };
    }
    return this.state;
  }

  /** Resolves when the first table or failure is known, or after `timeoutMs`. */
  async ready(timeoutMs: number): Promise<void> {
    if (this.state.status !== 'starting') return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.waiters.push(done);
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.settleTimer);
    clearTimeout(this.retryTimer);
    clearInterval(this.watchdog);
    this.killChild();
    this.release();
  }

  private release(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  private killChild(): void {
    const child = this.child;
    this.child = undefined;
    if (child) child.kill();
  }

  private setState(state: GpuState): void {
    this.state = state;
    if (state.status !== 'starting') this.release();
  }

  private launch(): void {
    if (this.stopped) return;
    const executable = this.findExecutable();
    if (executable === null) {
      // Not installed: unsupported, checked again rarely in case a driver is installed later.
      this.setState({ status: 'unavailable', reason: 'unsupported' });
      this.scheduleRetry(this.maxRetryMs);
      return;
    }
    let child: GpuChild;
    try {
      child = this.spawnGpu(executable, NVIDIA_SMI_ARGS);
    } catch (error) {
      this.fail(reasonFromError(error));
      return;
    }
    this.child = child;
    this.pending = [];
    this.errorText = '';
    this.lastActivityMs = this.now();
    let buffered = '';
    const onText = (chunk: Buffer | string) => {
      this.lastActivityMs = this.now();
      buffered += chunk.toString();
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? '';
      for (const line of lines) this.onLine(line.trim());
    };
    child.stdout.on('data', onText);
    child.stderr.on('data', (chunk: Buffer | string) => {
      this.errorText = (this.errorText + chunk.toString()).slice(-2000);
    });
    child.on('error', (error) => {
      if (this.child === child) this.fail(reasonFromError(error));
    });
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = undefined;
      const reason = classifyGpuError(this.errorText);
      this.fail(this.state.status === 'ok' ? 'error' : reason);
    });
    clearInterval(this.watchdog);
    this.watchdog = setInterval(
      () => {
        if (this.now() - this.lastActivityMs > this.silenceMs && this.child) {
          this.killChild();
          this.fail('error');
        }
      },
      Math.max(10, Math.floor(this.silenceMs / 3)),
    );
    this.watchdog.unref();
  }

  private onLine(line: string): void {
    if (line === '') return;
    const reading = parseGpuLine(line);
    if (reading === null) {
      // Error text is printed on stdout by some versions.
      this.errorText = (this.errorText + line + '\n').slice(-2000);
      return;
    }
    if (reading.index === 0) this.pending = [];
    this.pending.push(reading);
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.publish(), this.settleMs);
    this.settleTimer.unref();
  }

  private publish(): void {
    if (this.pending.length === 0) return;
    this.failures = 0;
    this.setState({
      status: 'ok',
      readings: this.pending,
      receivedAtMs: this.now(),
    });
    this.pending = [];
  }

  private fail(reason: UnavailableReason): void {
    this.setState({ status: 'unavailable', reason });
    this.failures += 1;
    // A GPU that is unsupported or denied is checked rarely; a plain error is retried with a growing delay.
    const delay =
      reason === 'error'
        ? Math.min(this.retryMs * 2 ** (this.failures - 1), this.maxRetryMs)
        : this.maxRetryMs;
    this.scheduleRetry(delay);
  }

  private scheduleRetry(delayMs: number): void {
    if (this.stopped) return;
    clearInterval(this.watchdog);
    this.killChild();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.launch(), delayMs);
    this.retryTimer.unref();
  }
}

function reasonFromError(error: unknown): UnavailableReason {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT') return 'unsupported';
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  return 'error';
}

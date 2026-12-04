import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Collector } from '../collectors/types.js';
import { ok } from '../collectors/types.js';
import type { LogFields, LogLevel, Logger } from '../logging/types.js';
import { Agent } from './agent.js';
import { MIN_NODE_VERSION, assertNodeVersion } from './node-version.js';
import { UnsupportedPlatformError, selectPlatform } from './platform.js';
import { installShutdownHandlers } from './signals.js';
import { startAgent } from './start.js';

function recordingLogger() {
  const lines: {
    level: LogLevel;
    component: string;
    message: string;
    fields?: LogFields;
  }[] = [];
  const logger: Logger = {
    log: (level, component, message, fields) =>
      lines.push({ level, component, message, ...(fields ? { fields } : {}) }),
  };
  return { lines, logger };
}

const collector = (id: string, collect: Collector['collect']): Collector => ({
  id,
  group: 'fast',
  collect,
});

describe('platform selection (AC1)', () => {
  it('maps linux and win32 to their adapters', () => {
    expect(selectPlatform('linux')).toBe('linux');
    expect(selectPlatform('win32')).toBe('windows');
  });

  it('exits with a clear error on any other platform', () => {
    expect(() => selectPlatform('darwin')).toThrow(UnsupportedPlatformError);
    expect(() => selectPlatform('freebsd')).toThrow(
      /Unsupported platform "freebsd".*Linux and Windows only/,
    );
  });

  it('loads only the adapter of the selected platform', () => {
    const { logger } = recordingLogger();
    expect(startAgent({ logger, platform: 'linux' }).adapter.platform).toBe(
      'linux',
    );
    expect(startAgent({ logger, platform: 'win32' }).adapter.platform).toBe(
      'windows',
    );
    expect(() => startAgent({ logger, platform: 'darwin' })).toThrow(
      UnsupportedPlatformError,
    );
  });

  it('logs which platform and collectors were loaded', () => {
    const { logger, lines } = recordingLogger();
    startAgent({ logger, platform: 'linux' });
    expect(lines[0]).toMatchObject({
      message: 'Agent started',
      fields: { platform: 'linux' },
    });
  });
});

describe('Node.js version (AC5)', () => {
  it('accepts the minimum version and newer', () => {
    expect(() => assertNodeVersion(`${MIN_NODE_VERSION}.0`)).not.toThrow();
    expect(() => assertNodeVersion('22.21.3')).not.toThrow();
    expect(() => assertNodeVersion('24.1.0')).not.toThrow();
  });

  it('rejects Node 22 before 22.15 (no system certificates, node:sqlite behind a flag)', () => {
    expect(() => assertNodeVersion('22.14.9')).toThrow(/22\.15 or newer/);
    expect(() => assertNodeVersion('22.0.0')).toThrow(/not supported/);
  });

  it('rejects an older version with a clear message', () => {
    expect(() => assertNodeVersion('20.11.1')).toThrow(
      /Node\.js 20\.11\.1 is not supported.*22\.15 or newer/,
    );
  });

  it('rejects an unreadable version instead of passing it', () => {
    expect(() => assertNodeVersion('')).toThrow();
    expect(() => assertNodeVersion('abc')).toThrow();
  });

  it('is checked when the agent starts', () => {
    const { logger } = recordingLogger();
    expect(() =>
      startAgent({ logger, platform: 'linux', nodeVersion: '18.0.0' }),
    ).toThrow(/not supported/);
  });
});

describe('collector isolation (AC3)', () => {
  it('logs a throwing collector and keeps the others running', async () => {
    const { logger, lines } = recordingLogger();
    const agent = new Agent(
      {
        platform: 'linux',
        collectors: [
          collector('linux.broken', () => Promise.reject(new Error('boom'))),
          collector('linux.cpu', () => Promise.resolve(ok(12.5))),
          collector('linux.sync-throw', () => {
            throw new Error('sync boom');
          }),
        ],
      },
      logger,
    );
    const results = await agent.runAll();
    expect(results.get('linux.cpu')).toEqual({ status: 'ok', value: 12.5 });
    expect(results.get('linux.broken')).toMatchObject({
      status: 'unavailable',
      reason: 'error',
    });
    expect(results.get('linux.sync-throw')).toMatchObject({
      status: 'unavailable',
      reason: 'error',
    });
    const errors = lines.filter((line) => line.level === 'error');
    expect(errors.map((line) => line.fields?.['collector']).sort()).toEqual([
      'linux.broken',
      'linux.sync-throw',
    ]);
  });

  it('logs only the error message, never the error object', async () => {
    const { logger, lines } = recordingLogger();
    const agent = new Agent({ platform: 'linux', collectors: [] }, logger);
    await agent.runCollector(
      collector('x', () => Promise.reject(new Error('disk read failed'))),
    );
    expect(JSON.stringify(lines)).toContain('disk read failed');
    expect(JSON.stringify(lines)).not.toContain('stack');
  });
});

describe('stopping the agent', () => {
  it('runs stop hooks in reverse order, once, even if one fails', async () => {
    const { logger, lines } = recordingLogger();
    const agent = new Agent({ platform: 'linux', collectors: [] }, logger);
    const order: string[] = [];
    agent.onStop(() => void order.push('first'));
    agent.onStop(() => {
      throw new Error('hook failed');
    });
    agent.onStop(() => void order.push('last'));
    await agent.stop();
    await agent.stop();
    expect(order).toEqual(['last', 'first']);
    expect(
      lines.filter((line) => line.message === 'A stop hook failed'),
    ).toHaveLength(1);
  });
});

describe('shutdown signals (AC2)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function host() {
    const emitter = new EventEmitter();
    const exits: number[] = [];
    return {
      emitter,
      exits,
      host: {
        on: (signal: string, listener: () => void) =>
          emitter.on(signal, listener),
        exit: (code: number) => void exits.push(code),
      },
    };
  }

  it.each(['SIGINT', 'SIGTERM', 'SIGBREAK'])(
    'stops timers and exits 0 on %s',
    async (signal) => {
      const { logger } = recordingLogger();
      const agent = new Agent({ platform: 'linux', collectors: [] }, logger);
      const timer = setInterval(() => undefined, 1000);
      agent.onStop(() => clearInterval(timer));
      const h = host();
      installShutdownHandlers(agent, logger, { host: h.host });
      h.emitter.emit(signal);
      await vi.advanceTimersByTimeAsync(10);
      expect(h.exits).toEqual([0]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('exits with code 1 when stopping takes longer than 5 seconds', async () => {
    const { logger } = recordingLogger();
    const agent = new Agent({ platform: 'linux', collectors: [] }, logger);
    agent.onStop(() => new Promise<void>(() => undefined));
    const h = host();
    installShutdownHandlers(agent, logger, { host: h.host });
    h.emitter.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(4999);
    expect(h.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(h.exits).toEqual([1]);
  });

  it('ignores a second signal while stopping', async () => {
    const { logger } = recordingLogger();
    const agent = new Agent({ platform: 'linux', collectors: [] }, logger);
    const stop = vi.spyOn(agent, 'stop');
    const h = host();
    installShutdownHandlers(agent, logger, { host: h.host });
    h.emitter.emit('SIGINT');
    h.emitter.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(10);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(h.exits).toEqual([0]);
  });
});

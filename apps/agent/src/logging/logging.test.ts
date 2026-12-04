import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Collector } from '../collectors/types.js';
import { ok } from '../collectors/types.js';
import { loadLogEnv } from '../config/env.js';
import { Agent, isFailureMilestone } from '../lifecycle/agent.js';
import { createAgentLogger } from './index.js';
import { createLogger } from './logger.js';
import { redactText, redactValue } from './redact.js';
import { createRotatingFileWriter } from './rotating-file.js';

function capture(
  options: Parameters<typeof createLogger>[0] extends infer O
    ? Partial<O>
    : never = {},
) {
  const lines: string[] = [];
  const logger = createLogger({
    write: (line) => lines.push(line),
    level: 'debug',
    ...options,
  });
  return {
    lines,
    logger,
    parsed: () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

const tempDirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'smd-log-'));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe('log line format (AC1)', () => {
  it('is one valid JSON object with a UTC timestamp, level, component and message', () => {
    const { logger, lines, parsed } = capture({
      now: () => new Date('2026-12-04T10:15:30.123Z'),
    });
    logger.log('info', 'lifecycle', 'Agent started', { platform: 'linux' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(parsed()[0]).toEqual({
      time: '2026-12-04T10:15:30.123Z',
      level: 'info',
      component: 'lifecycle',
      message: 'Agent started',
      platform: 'linux',
    });
  });

  it('keeps a multi-line message on one line and does not let a field overwrite a reserved key', () => {
    const { logger, lines, parsed } = capture();
    logger.log('warn', 'c', 'first\nsecond', { level: 'fake', time: 'fake' });
    expect(lines[0]?.split('\n')).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({
      level: 'warn',
      field_level: 'fake',
      field_time: 'fake',
    });
  });

  it('filters by level', () => {
    const { logger, lines } = capture({ level: 'warn' });
    logger.log('debug', 'c', 'd');
    logger.log('info', 'c', 'i');
    logger.log('warn', 'c', 'w');
    logger.log('error', 'c', 'e');
    expect(lines).toHaveLength(2);
  });
});

describe('secret redaction (AC2)', () => {
  const SECRETS = [
    'fixture_enrollment_token_value_1',
    'fixture_credential_value_2',
    'fixture-bearer-value-3',
    'fixture_password_value_4',
    'fixture_api_key_value_5',
  ];
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.fixturesignature';
  const PEM =
    '-----BEGIN PRIVATE KEY-----\nMIIfixturekeymaterial\n-----END PRIVATE KEY-----';

  it('never writes a credential, token or Authorization value, wherever it appears', () => {
    const { logger, lines } = capture({ repeatWindowMs: 0 });
    logger.log('info', 'auth', 'enrolling', {
      enrollment_token: SECRETS[0],
      credential: SECRETS[1],
      headers: { Authorization: `Bearer ${SECRETS[2]}`, accept: 'json' },
      nested: {
        deeper: { password: SECRETS[3], list: [{ apiKey: SECRETS[4] }] },
      },
    });
    logger.log(
      'error',
      'auth',
      `request failed: Authorization: Bearer ${SECRETS[2]}`,
    );
    logger.log(
      'error',
      'auth',
      `bad config token=${SECRETS[0]} password: ${SECRETS[3]}`,
    );
    logger.log('error', 'auth', 'rejected', {
      error: new Error(`401 for Bearer ${SECRETS[2]}`),
    });
    logger.log('info', 'misc', 'innocent field names', {
      note: JWT,
      blob: PEM,
      header: `Bearer ${SECRETS[2]}`,
    });
    const output = lines.join('\n');
    for (const secret of [...SECRETS, JWT, 'MIIfixturekeymaterial']) {
      expect(output, secret).not.toContain(secret);
    }
    expect(output).toContain('[redacted]');
    // Harmless data survives.
    expect(output).toContain('accept');
    expect(output).toContain('enrolling');
  });

  it('logs an error as name and message only, never its stack', () => {
    const { logger, lines } = capture();
    const error = new Error('disk read failed');
    error.stack =
      'Error: disk read failed\n    at C:\\Users\\someone\\agent\\file.ts:1:1';
    logger.log('error', 'c', 'failed', { error });
    expect(lines[0]).toContain('disk read failed');
    expect(lines[0]).not.toContain('someone');
    expect(lines[0]).not.toContain('at C:');
  });

  it('redacts a secret in a collector failure message logged by the agent', async () => {
    const { logger, lines } = capture();
    const agent = new Agent({ platform: 'linux', collectors: [] }, logger);
    await agent.runCollector({
      id: 'x',
      group: 'fast',
      collect: () =>
        Promise.reject(new Error(`upstream said token=${SECRETS[0]}`)),
    });
    expect(lines.join('\n')).not.toContain(SECRETS[0]);
  });

  it('handles circular data, deep nesting and long strings without throwing', () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular['self'] = circular;
    expect(() => JSON.stringify(redactValue(circular))).not.toThrow();
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 20; i += 1) deep = { child: deep };
    expect(JSON.stringify(redactValue(deep))).toContain('[truncated]');
    expect(redactText('a'.repeat(5000)).length).toBeLessThan(2100);
  });
});

describe('rotation (AC3)', () => {
  it('rotates at the size limit and keeps total storage within the cap', () => {
    const dir = tempDir();
    const writer = createRotatingFileWriter({
      dir,
      maxFileBytes: 1024,
      maxFiles: 3,
    });
    for (let i = 0; i < 500; i += 1)
      writer.write(`${String(i).padStart(4, '0')} ${'x'.repeat(95)}`);
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['agent.1.log', 'agent.2.log', 'agent.log']);
    const total = files.reduce(
      (sum, name) => sum + statSync(join(dir, name)).size,
      0,
    );
    expect(total).toBeLessThanOrEqual(writer.capBytes);
    expect(writer.capBytes).toBe(3072);
    for (const name of files)
      expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(1024);
    // The newest line is in the current file; the oldest are gone.
    expect(readFileSync(join(dir, 'agent.log'), 'utf8')).toContain('0499');
    const all = files
      .map((name) => readFileSync(join(dir, name), 'utf8'))
      .join('');
    expect(all).not.toContain('0000 ');
  });

  it('keeps a single file when maxFiles is 1', () => {
    const dir = tempDir();
    const writer = createRotatingFileWriter({
      dir,
      maxFileBytes: 512,
      maxFiles: 1,
    });
    for (let i = 0; i < 100; i += 1) writer.write('y'.repeat(100));
    expect(readdirSync(dir)).toEqual(['agent.log']);
    expect(statSync(join(dir, 'agent.log')).size).toBeLessThanOrEqual(512);
  });

  it('cuts a single line larger than a whole file so the cap still holds', () => {
    const dir = tempDir();
    const writer = createRotatingFileWriter({
      dir,
      maxFileBytes: 512,
      maxFiles: 2,
    });
    writer.write('z'.repeat(5000));
    expect(statSync(join(dir, 'agent.log')).size).toBeLessThanOrEqual(512);
  });

  it('continues an existing log file after a restart', () => {
    const dir = tempDir();
    createRotatingFileWriter({ dir, maxFileBytes: 1024, maxFiles: 2 }).write(
      'first',
    );
    createRotatingFileWriter({ dir, maxFileBytes: 1024, maxFiles: 2 }).write(
      'second',
    );
    expect(readFileSync(join(dir, 'agent.log'), 'utf8')).toBe(
      'first\nsecond\n',
    );
  });

  it('counts a failed write instead of throwing', () => {
    const dir = join(tempDir(), 'logs');
    const writer = createRotatingFileWriter({
      dir,
      maxFileBytes: 1024,
      maxFiles: 2,
    });
    rmSync(dir, { recursive: true, force: true });
    expect(() => writer.write('lost')).not.toThrow();
    expect(writer.failedWrites()).toBe(1);
  });

  it('rejects invalid limits', () => {
    const dir = tempDir();
    expect(() =>
      createRotatingFileWriter({ dir, maxFileBytes: 10, maxFiles: 2 }),
    ).toThrow(RangeError);
    expect(() =>
      createRotatingFileWriter({ dir, maxFileBytes: 1024, maxFiles: 0 }),
    ).toThrow(RangeError);
  });

  it('is configured by AGENT_LOG_* settings with safe bounds', () => {
    expect(loadLogEnv({})).toMatchObject({
      LOG_LEVEL: 'info',
      AGENT_LOG_MAX_FILE_BYTES: 5 * 1024 * 1024,
      AGENT_LOG_MAX_FILES: 5,
    });
    const exits: number[] = [];
    const hooks = {
      report: () => undefined,
      exit: (code: number): never => {
        exits.push(code);
        throw new Error('exit');
      },
    };
    expect(() => loadLogEnv({ AGENT_LOG_MAX_FILES: '0' }, hooks)).toThrow(
      'exit',
    );
    expect(() => loadLogEnv({ AGENT_LOG_MAX_FILE_BYTES: '10' }, hooks)).toThrow(
      'exit',
    );
    expect(exits).toEqual([1, 1]);
  });

  it('writes the file only when asked: no directory is created without fileLogging', () => {
    const dir = join(tempDir(), 'not-created');
    const env = loadLogEnv({ AGENT_LOG_DIR: dir });
    createAgentLogger(env, { fileLogging: false });
    expect(existsSync(dir)).toBe(false);
    createAgentLogger(env);
    expect(existsSync(dir)).toBe(true);
  });
});

describe('repeated failures do not flood the log (AC5)', () => {
  it('suppresses identical lines inside the window and reports the count afterwards', () => {
    let now = new Date('2026-12-04T10:00:00.000Z');
    const { logger, parsed } = capture({ now: () => now });
    for (let i = 0; i < 5; i += 1)
      logger.log('error', 'collector', 'Collector linux.cpu failed');
    expect(parsed()).toHaveLength(1);
    now = new Date('2026-12-04T10:01:00.001Z');
    logger.log('error', 'collector', 'Collector linux.cpu failed');
    expect(parsed()).toHaveLength(2);
    expect(parsed()[1]).toMatchObject({ repeats_suppressed: 4 });
  });

  it('reports suppressed repeats on close and treats different messages separately', () => {
    const { logger, parsed } = capture({
      now: () => new Date('2026-12-04T10:00:00.000Z'),
    });
    logger.log('error', 'collector', 'a');
    logger.log('error', 'collector', 'a');
    logger.log('error', 'collector', 'b');
    logger.close();
    expect(parsed().map((line) => line['message'])).toEqual(['a', 'b', 'a']);
    expect(parsed()[2]).toMatchObject({ repeats_suppressed: 1 });
  });

  it('logs a collector that keeps failing only at 1, 3, 10, 30, 100 failures, with the count', async () => {
    const { logger, parsed } = capture({ repeatWindowMs: 0 });
    let fail = true;
    const flaky: Collector = {
      id: 'linux.cpu',
      group: 'fast',
      collect: () =>
        fail ? Promise.reject(new Error('boom')) : Promise.resolve(ok(1)),
    };
    const agent = new Agent({ platform: 'linux', collectors: [flaky] }, logger);
    for (let i = 0; i < 12; i += 1) await agent.runCollector(flaky);
    const failures = parsed().filter((line) => line['level'] === 'error');
    expect(failures.map((line) => line['consecutive_failures'])).toEqual([
      1, 3, 10,
    ]);
    fail = false;
    await agent.runCollector(flaky);
    expect(parsed().at(-1)).toMatchObject({
      message: 'Collector linux.cpu recovered',
      failures_before_recovery: 12,
    });
  });

  it('does not report a recovery after a single failure, and restarts the count', async () => {
    const { logger, parsed } = capture({ repeatWindowMs: 0 });
    let fail = true;
    const flaky: Collector = {
      id: 'c',
      group: 'fast',
      collect: () =>
        fail ? Promise.reject(new Error('x')) : Promise.resolve(ok(1)),
    };
    const agent = new Agent({ platform: 'linux', collectors: [flaky] }, logger);
    await agent.runCollector(flaky);
    fail = false;
    await agent.runCollector(flaky);
    fail = true;
    await agent.runCollector(flaky);
    expect(
      parsed().filter((line) => line['message'] === 'Collector c recovered'),
    ).toHaveLength(0);
    expect(parsed().filter((line) => line['level'] === 'error')).toHaveLength(
      2,
    );
  });

  it('lists the milestones', () => {
    const hits = Array.from({ length: 1001 }, (_, i) => i).filter(
      isFailureMilestone,
    );
    expect(hits).toEqual([1, 3, 10, 30, 100, 300, 1000]);
  });
});

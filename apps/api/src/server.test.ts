import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { defineEndpoint } from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createCapturingLogger } from './logging/logger.js';
import { defineRoute } from './http/routes.js';
import { installShutdownHandlers } from './server.js';
import { startTestApp } from './testing/test-app.js';
import type { TestApp } from './testing/test-app.js';

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const slow = (ms: number) =>
  defineRoute({
    contract: defineEndpoint({
      id: 'T',
      method: 'GET',
      path: '/api/v1/_test/slow',
      auth: 'none',
      roles: [],
      response: z.unknown(),
    }),
    handler: async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      res.json({ done: true });
    },
  });

describe('graceful shutdown (AC: graceful shutdown)', () => {
  it('lets a request in flight finish, refuses new connections, then runs the close hook once', async () => {
    let closed = 0;
    test = await startTestApp({
      routes: [slow(300)],
      onClose: () => {
        closed += 1;
      },
    });
    const inFlight = fetch(`${test.url}/api/v1/_test/slow`).then((response) =>
      response.json(),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    const closing = test.close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(fetch(`${test.url}/api/v1/_test/slow`)).rejects.toThrow();
    expect(await inFlight).toEqual({ done: true });
    await closing;
    expect(closed).toBe(1);
    await test.close(); // safe to call twice
    expect(closed).toBe(1);
  });

  it('closes what is left after the grace period and still runs the close hook', async () => {
    let closed = 0;
    test = await startTestApp({
      routes: [slow(5000)],
      graceMs: 150,
      onClose: () => {
        closed += 1;
      },
    });
    const outcome = fetch(`${test.url}/api/v1/_test/slow`).then(
      () => 'answered',
      () => 'cut',
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const started = Date.now();
    await test.close();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await outcome).toBe('cut');
    expect(closed).toBe(1);
    expect(
      test.lines.some(
        (line) =>
          line['msg'] === 'Shutdown grace period over; closing connections',
      ),
    ).toBe(true);
  });

  it('does not wait for idle keep-alive connections', async () => {
    test = await startTestApp({ routes: [slow(1)] });
    const agent = new (await import('node:http')).Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = request(
        `${test!.url}/api/v1/_test/slow`,
        { agent },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end();
    });
    const started = Date.now();
    await test.close();
    agent.destroy();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('still stops when the close hook fails, and says so', async () => {
    test = await startTestApp({
      routes: [slow(1)],
      onClose: () => {
        throw new Error('pool refused to close');
      },
    });
    await test.close();
    expect(
      test.lines.some((line) => line['msg'] === 'A close hook failed'),
    ).toBe(true);
  });
});

describe('signals', () => {
  it('closes once on SIGTERM and exits 0; a second signal exits 1 at once', async () => {
    const { logger } = createCapturingLogger();
    test = await startTestApp({ routes: [slow(1)] });
    const signals = new EventEmitter();
    const exits: number[] = [];
    const remove = installShutdownHandlers(
      test.running,
      logger,
      (code) => exits.push(code),
      signals,
    );
    signals.emit('SIGTERM', 'SIGTERM');
    signals.emit('SIGINT', 'SIGINT');
    expect(exits).toEqual([1]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(exits).toEqual([1, 0]);
    remove();
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(signals.listenerCount('SIGINT')).toBe(0);
  });
});

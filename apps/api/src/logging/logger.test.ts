import { describe, expect, it } from 'vitest';
import { createCapturingLogger } from './logger.js';

const SECRET = `smdc_${'Qz8-_x7Y'.repeat(6).slice(0, 43)}`;

describe('structured logging with redaction (AC)', () => {
  it('writes JSON with the service name, an ISO time and the level', () => {
    const { logger, lines } = createCapturingLogger();
    logger.info({ route: '/api/v1/health' }, 'hello');
    expect(lines[0]).toMatchObject({
      service: 'smd-api',
      msg: 'hello',
      route: '/api/v1/health',
      level: 30,
    });
    expect(String(lines[0]?.['time'])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts credential-named fields at any depth and credential-shaped values anywhere', () => {
    const { logger, lines } = createCapturingLogger();
    logger.info(
      {
        authorization: `Bearer ${SECRET}`,
        nested: { api_key: 'x', note: SECRET, ok: 'fine' },
        list: [SECRET],
      },
      'fields',
    );
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('Bearer');
    expect(lines[0]).toMatchObject({
      authorization: '[redacted]',
      nested: { api_key: '[redacted]', note: '[redacted]', ok: 'fine' },
    });
  });

  it('redacts credentials inside the message text', () => {
    const { logger, lines } = createCapturingLogger();
    logger.warn(`call failed for ${SECRET} with password=hunter2`);
    logger.warn({ request_id: 'r1' }, `token=${SECRET} rejected`);
    const text = JSON.stringify(lines);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('hunter2');
  });

  it('logs an error as name and message only, never the stack or host paths', () => {
    const { logger, lines } = createCapturingLogger();
    const error = new Error(`boom ${SECRET}`);
    logger.error({ err: error, error }, 'failed');
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('stack');
    expect(text).not.toMatch(/[A-Za-z]:\\|\/Users\/|node_modules|\.ts:\d+/);
    expect(lines[0]?.['error']).toEqual({
      name: 'Error',
      message: 'boom [redacted]',
    });
  });

  it('respects the level', () => {
    const { logger, lines } = createCapturingLogger('warn');
    logger.info('quiet');
    logger.warn('loud');
    expect(lines.map((line) => line['msg'])).toEqual(['loud']);
  });
});

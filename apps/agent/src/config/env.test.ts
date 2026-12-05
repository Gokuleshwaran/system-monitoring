import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

function hooks() {
  const reported: string[] = [];
  return {
    reported,
    report: (m: string) => reported.push(m),
    exit: (code: number): never => {
      throw new Error(`exit:${code}`);
    },
  };
}

describe('agent loadEnv', () => {
  it('takes an optional AGENT_QUEUE_DIR (E7-16)', () => {
    expect(
      loadEnv({ API_BASE_URL: 'https://a.example.com' }).AGENT_QUEUE_DIR,
    ).toBeUndefined();
    expect(
      loadEnv({
        API_BASE_URL: 'https://a.example.com',
        AGENT_QUEUE_DIR: '/data/q',
      }).AGENT_QUEUE_DIR,
    ).toBe('/data/q');
  });

  it('accepts an https API URL and defaults the log level', () => {
    const env = loadEnv({ API_BASE_URL: 'https://api.example.com' });
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('exits non-zero naming a missing API_BASE_URL', () => {
    const h = hooks();
    expect(() => loadEnv({}, h)).toThrowError('exit:1');
    expect(h.reported[0]).toContain('API_BASE_URL');
  });

  it('rejects a non-https API URL', () => {
    const h = hooks();
    expect(() =>
      loadEnv({ API_BASE_URL: 'http://api.example.com' }, h),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('https');
  });

  it('rejects an unknown log level', () => {
    const h = hooks();
    expect(() =>
      loadEnv(
        { API_BASE_URL: 'https://api.example.com', LOG_LEVEL: 'loud' },
        h,
      ),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('LOG_LEVEL');
  });
});

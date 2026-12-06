import { describe, expect, it } from 'vitest';
import { workerEnvSchema } from './env.js';

const base = {
  WORKER_DATABASE_URL: 'postgres://smd_worker.proj:secret@pooler:6543/postgres',
};

describe('worker environment', () => {
  it('applies the defaults', () => {
    const env = workerEnvSchema.parse(base);
    expect(env.WORKER_HEALTH_PORT).toBe(4100);
    expect(env.WORKER_DATABASE_POOL_MAX).toBe(2);
    expect(env.LOG_LEVEL).toBe('info');
  });
  it('requires the database url', () => {
    expect(workerEnvSchema.safeParse({}).success).toBe(false);
    expect(workerEnvSchema.safeParse({ WORKER_DATABASE_URL: '' }).success).toBe(
      false,
    );
  });
  it('refuses the development password in production', () => {
    const r = workerEnvSchema.safeParse({
      NODE_ENV: 'production',
      WORKER_DATABASE_URL: 'postgres://smd_worker:smd_worker_dev_only@h/db',
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).not.toContain(
      'smd_worker_dev_only',
    );
  });
  it('bounds the pool and the port', () => {
    expect(
      workerEnvSchema.safeParse({ ...base, WORKER_DATABASE_POOL_MAX: '6' })
        .success,
    ).toBe(false);
    expect(
      workerEnvSchema.safeParse({ ...base, WORKER_HEALTH_PORT: '0' }).success,
    ).toBe(false);
  });
});

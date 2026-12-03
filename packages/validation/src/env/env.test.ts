import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EnvValidationError, parseEnv, parseEnvOrExit } from './env.js';

const schema = z.object({
  API_PORT: z.coerce.number().int().min(1).max(65535),
  SECRET_KEY: z.string().min(1, 'must not be empty'),
});

describe('parseEnv', () => {
  it('returns typed values for valid input', () => {
    expect(parseEnv(schema, { API_PORT: '4000', SECRET_KEY: 'x' })).toEqual({
      API_PORT: 4000,
      SECRET_KEY: 'x',
    });
  });

  it('names a missing variable', () => {
    expect(() => parseEnv(schema, { API_PORT: '4000' })).toThrowError(
      /SECRET_KEY: is required/,
    );
  });

  it('rejects a wrong-typed variable', () => {
    expect(() =>
      parseEnv(schema, { API_PORT: 'abc', SECRET_KEY: 'x' }),
    ).toThrowError(/API_PORT/);
  });

  it('never echoes received values', () => {
    const secret = 'super-secret-value-123';
    try {
      parseEnv(schema, { API_PORT: secret, SECRET_KEY: '' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe('parseEnvOrExit', () => {
  it('reports and exits with code 1 on failure', () => {
    const reported: string[] = [];
    const hooks = {
      report: (m: string) => reported.push(m),
      exit: (code: number): never => {
        throw new Error(`exit:${code}`);
      },
    };
    expect(() => parseEnvOrExit(schema, {}, hooks)).toThrowError('exit:1');
    expect(reported[0]).toContain('API_PORT');
    expect(reported[0]).toContain('SECRET_KEY');
  });
});

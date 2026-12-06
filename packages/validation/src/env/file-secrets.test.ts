import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  EnvValidationError,
  parseEnvOrExit,
  resolveFileSecrets,
} from './env.js';

const files: Record<string, string> = {
  '/run/secrets/db': 'postgres://user:s3cr3t@host:6543/db\n',
  '/run/secrets/crlf': 'value\r\n',
  '/run/secrets/empty': '\n',
};
const read = (path: string): string => {
  const text = files[path];
  if (text === undefined) throw new Error('ENOENT');
  return text;
};

describe('resolveFileSecrets', () => {
  it('leaves the environment alone when no _FILE variable is set', () => {
    const source = { A: '1' };
    expect(resolveFileSecrets(source, ['A', 'B'], read)).toEqual(source);
  });
  it('reads the value from the file and drops one trailing newline', () => {
    const resolved = resolveFileSecrets(
      { DB_FILE: '/run/secrets/db' },
      ['DB'],
      read,
    );
    expect(resolved['DB']).toBe('postgres://user:s3cr3t@host:6543/db');
  });
  it('drops a trailing CRLF too, and only one line ending', () => {
    expect(
      resolveFileSecrets({ X_FILE: '/run/secrets/crlf' }, ['X'], read)['X'],
    ).toBe('value');
  });
  it('treats an empty _FILE variable as not set', () => {
    expect(resolveFileSecrets({ DB_FILE: '' }, ['DB'], read)).toEqual({
      DB_FILE: '',
    });
  });
  it('refuses setting both the value and the file', () => {
    expect(() =>
      resolveFileSecrets({ DB: 'x', DB_FILE: '/run/secrets/db' }, ['DB'], read),
    ).toThrow(/DB: set both as DB and DB_FILE/);
  });
  it('refuses a relative path, a missing file and an empty file', () => {
    expect(() =>
      resolveFileSecrets({ DB_FILE: 'secrets/db' }, ['DB'], read),
    ).toThrow(/absolute path/);
    expect(() =>
      resolveFileSecrets({ DB_FILE: '/run/secrets/none' }, ['DB'], read),
    ).toThrow(/cannot be read/);
    expect(() =>
      resolveFileSecrets({ DB_FILE: '/run/secrets/empty' }, ['DB'], read),
    ).toThrow(/empty/);
  });
  it('lists every problem at once', () => {
    try {
      resolveFileSecrets(
        { A_FILE: 'rel', B_FILE: '/run/secrets/none' },
        ['A', 'B'],
        read,
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect((error as Error).message).toContain('A_FILE');
      expect((error as Error).message).toContain('B_FILE');
    }
  });
  it('never puts a secret value or the file content in a message', () => {
    try {
      resolveFileSecrets(
        { DB: 's3cr3t-value', DB_FILE: '/run/secrets/db' },
        ['DB'],
        read,
      );
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('s3cr3t');
    }
  });
  it('does not change the input object', () => {
    const source = { DB_FILE: '/run/secrets/db' };
    resolveFileSecrets(source, ['DB'], read);
    expect(source).toEqual({ DB_FILE: '/run/secrets/db' });
  });
});

describe('parseEnvOrExit with file secrets', () => {
  const schema = z.object({ DB: z.string().min(1) });
  const hooks = () => {
    const reported: string[] = [];
    return {
      reported,
      report: (m: string) => reported.push(m),
      exit: (code: number): never => {
        throw new Error(`exit:${code}`);
      },
    };
  };
  it('exits 1 with a safe message when a secret file is unusable', () => {
    const h = hooks();
    expect(() =>
      parseEnvOrExit(schema, { DB_FILE: '/definitely/not/a/file' }, h, {
        fileSecrets: ['DB'],
      }),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('DB_FILE: the file cannot be read');
  });
  it('without the option it does not look at _FILE variables', () => {
    const h = hooks();
    expect(() =>
      parseEnvOrExit(schema, { DB_FILE: '/run/secrets/db' }, h),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('DB: is required');
  });
});

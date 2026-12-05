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

describe('web loadEnv', () => {
  it('defaults the public API base URL for local development', () => {
    expect(loadEnv({}).NEXT_PUBLIC_API_BASE_URL).toBe('http://localhost:4000');
  });

  it('exits non-zero for an invalid public API URL, naming the variable', () => {
    const h = hooks();
    expect(() => loadEnv({ NEXT_PUBLIC_API_BASE_URL: 'nope' }, h)).toThrowError(
      'exit:1',
    );
    expect(h.reported[0]).toContain('NEXT_PUBLIC_API_BASE_URL');
  });

  it('only exposes NEXT_PUBLIC_* keys', () => {
    const env = loadEnv({
      SOME_SECRET: 'x',
      NEXT_PUBLIC_API_BASE_URL: 'https://a.example',
    });
    expect(Object.keys(env).every((k) => k.startsWith('NEXT_PUBLIC_'))).toBe(
      true,
    );
  });

  it('treats the Supabase settings as optional and an empty value as not set', () => {
    const env = loadEnv({
      NEXT_PUBLIC_SUPABASE_URL: '',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: '',
    });
    expect(env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
    expect(env.NEXT_PUBLIC_SUPABASE_ANON_KEY).toBeUndefined();
  });

  it('accepts the Supabase URL and anon key together', () => {
    const env = loadEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'https://abcdefgh.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'a'.repeat(40),
    });
    expect(env.NEXT_PUBLIC_SUPABASE_URL).toBe('https://abcdefgh.supabase.co');
  });

  it('exits non-zero when only one of the two Supabase settings is set', () => {
    const h = hooks();
    expect(() =>
      loadEnv({ NEXT_PUBLIC_SUPABASE_URL: 'https://abcdefgh.supabase.co' }, h),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('NEXT_PUBLIC_SUPABASE_URL');
  });
});

import { describe, expect, it } from 'vitest';
import { authClientFrom } from './supabase-auth';
import type { SupabaseAuthApi } from './supabase-auth';

type Listener = (event: string, session: unknown) => void;

function stub(
  overrides: {
    session?: unknown;
    getSessionError?: unknown;
    signInError?: { status?: number } | null | 'throw';
    signOutFails?: boolean;
  } = {},
) {
  const calls = { signOut: [] as unknown[], unsubscribed: 0 };
  let listener: Listener = () => undefined;
  const auth = {
    async getSession() {
      return {
        data: { session: overrides.session ?? null },
        error: overrides.getSessionError ?? null,
      };
    },
    onAuthStateChange(cb: Listener) {
      listener = cb;
      return {
        data: {
          subscription: { unsubscribe: () => (calls.unsubscribed += 1) },
        },
      };
    },
    async signInWithPassword() {
      if (overrides.signInError === 'throw') throw new Error('network');
      return { error: overrides.signInError ?? null };
    },
    async signOut(options: unknown) {
      calls.signOut.push(options);
      if (overrides.signOutFails) throw new Error('offline');
      return { error: null };
    },
  } as unknown as SupabaseAuthApi;
  return { auth, calls, emit: (s: unknown) => listener('SIGNED_IN', s) };
}

describe('authClientFrom (Supabase mapping)', () => {
  it('exposes only the access token of a session, never the refresh token', async () => {
    const { auth } = stub({
      session: { access_token: 'access-1', refresh_token: 'refresh-SECRET' },
    });
    const session = await authClientFrom(auth).getSession();
    expect(session).toEqual({ accessToken: 'access-1' });
    expect(JSON.stringify(session)).not.toContain('refresh-SECRET');
  });

  it('treats no session and a session error as signed out', async () => {
    expect(await authClientFrom(stub().auth).getSession()).toBeNull();
    expect(
      await authClientFrom(
        stub({ getSessionError: new Error('x') }).auth,
      ).getSession(),
    ).toBeNull();
  });

  it('maps wrong credentials (400, 422) to one reason and anything else to unavailable', async () => {
    for (const status of [400, 422]) {
      const result = await authClientFrom(
        stub({ signInError: { status } }).auth,
      ).signIn('a@b.c', 'pw');
      expect(result).toEqual({ ok: false, reason: 'invalid_credentials' });
    }
    for (const signInError of [{ status: 500 }, {}, 'throw'] as const) {
      const result = await authClientFrom(stub({ signInError }).auth).signIn(
        'a@b.c',
        'pw',
      );
      expect(result).toEqual({ ok: false, reason: 'unavailable' });
    }
    expect(await authClientFrom(stub().auth).signIn('a@b.c', 'pw')).toEqual({
      ok: true,
    });
  });

  it('forwards session changes as tokens and unsubscribes', () => {
    const { auth, emit, calls } = stub();
    const seen: unknown[] = [];
    const off = authClientFrom(auth).onChange((s) => seen.push(s));
    emit({ access_token: 't1', refresh_token: 'r' });
    emit(null);
    expect(seen).toEqual([{ accessToken: 't1' }, null]);
    off();
    expect(calls.unsubscribed).toBe(1);
  });

  it('signs out locally and does not throw when the remote call fails', async () => {
    const { auth, calls } = stub({ signOutFails: true });
    await authClientFrom(auth).signOut();
    expect(calls.signOut).toEqual([{ scope: 'local' }]);
  });
});

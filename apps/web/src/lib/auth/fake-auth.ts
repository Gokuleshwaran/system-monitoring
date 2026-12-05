// An in-memory `AuthClient` for tests (E8-4): no network, a controllable session, and every call recorded.
import type { AuthClient, AuthSession, SignInResult } from './types';

export interface FakeAuth extends AuthClient {
  readonly signInCalls: Array<{ email: string; password: string }>;
  signOutCalls: number;
  /** Changes the session as the Supabase client would after a refresh or an expiry. */
  set(session: AuthSession | null): void;
}

export function createFakeAuth(
  options: {
    session?: AuthSession | null;
    signIn?: (email: string, password: string) => SignInResult;
  } = {},
): FakeAuth {
  let session = options.session ?? null;
  const listeners = new Set<(s: AuthSession | null) => void>();
  const emit = () => {
    for (const listener of listeners) listener(session);
  };
  const fake: FakeAuth = {
    signInCalls: [],
    signOutCalls: 0,
    async getSession() {
      return session;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async signIn(email, password) {
      fake.signInCalls.push({ email, password });
      const result = options.signIn?.(email, password) ?? { ok: true };
      if (result.ok) {
        session = { accessToken: 'fake-access-token' };
        emit();
      }
      return result;
    },
    async signOut() {
      fake.signOutCalls += 1;
      session = null;
      emit();
    },
    set(next) {
      session = next;
      emit();
    },
  };
  return fake;
}

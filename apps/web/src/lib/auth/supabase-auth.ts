// The Supabase implementation of `AuthClient` (E8-4). Browser use only: the public anon key signs a user in, and the
// access token it returns is sent to the Express API as a Bearer token. The API verifies it and loads the role, so
// nothing here decides who may do what.
import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthClient, AuthSession, SignInResult } from './types';

/** The part of `supabase.auth` that is used, so the mapping can be tested with a stub. */
export type SupabaseAuthApi = Pick<
  SupabaseClient['auth'],
  'getSession' | 'onAuthStateChange' | 'signInWithPassword' | 'signOut'
>;

function toSession(
  session: { access_token: string } | null | undefined,
): AuthSession | null {
  return session ? { accessToken: session.access_token } : null;
}

export function authClientFrom(auth: SupabaseAuthApi): AuthClient {
  return {
    async getSession() {
      const { data, error } = await auth.getSession();
      return error ? null : toSession(data.session);
    },
    onChange(listener) {
      const { data } = auth.onAuthStateChange((_event, session) =>
        listener(toSession(session)),
      );
      return () => data.subscription.unsubscribe();
    },
    async signIn(email, password): Promise<SignInResult> {
      try {
        const { error } = await auth.signInWithPassword({ email, password });
        if (error === null) return { ok: true };
        // 400 and 422 are the answers for a wrong password, an unknown user or an unconfirmed address: all the same
        // message to the user, so the screen never says which one it was.
        return error.status === 400 || error.status === 422
          ? { ok: false, reason: 'invalid_credentials' }
          : { ok: false, reason: 'unavailable' };
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    },
    async signOut() {
      // A failed remote sign-out must not leave the user looking signed in: the local session is dropped regardless.
      await auth.signOut({ scope: 'local' }).catch(() => undefined);
    },
  };
}

export function createSupabaseAuthClient(
  url: string,
  anonKey: string,
): AuthClient {
  const supabase = createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
  });
  return authClientFrom(supabase.auth);
}

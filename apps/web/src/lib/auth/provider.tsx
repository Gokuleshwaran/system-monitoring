'use client';

// Authentication state for the whole app (E8-4). It owns the Supabase session, hands the access token to the API client
// on every request, and signs the user out when the API says the session is invalid. Everything below it is remounted
// on every sign-in or sign-out, so cached data of one session can never be shown to the next.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { ApiClientProvider } from '../api';
import { createSupabaseAuthClient } from './supabase-auth';
import type { AuthClient, AuthSession, SignInResult } from './types';

export type AuthStatus =
  'loading' | 'unconfigured' | 'signed_out' | 'signed_in';

export interface AuthContextValue {
  readonly status: AuthStatus;
  signIn(email: string, password: string): Promise<SignInResult>;
  signOut(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  readonly baseUrl: string;
  readonly supabaseUrl?: string | undefined;
  readonly supabaseAnonKey?: string | undefined;
  /** Replaces Supabase (tests). */
  readonly authClient?: AuthClient;
  /** The fetch implementation of the API client (tests). */
  readonly fetch?: typeof fetch;
  readonly children: ReactNode;
}

interface State {
  readonly status: AuthStatus;
  /** Changes on every sign-in or sign-out; used as a React key to drop everything cached for the old session. */
  readonly epoch: number;
}

export function AuthProvider(props: AuthProviderProps) {
  const { supabaseUrl, supabaseAnonKey, authClient: given } = props;
  const client = useMemo<AuthClient | null>(() => {
    if (given) return given;
    return supabaseUrl && supabaseAnonKey
      ? createSupabaseAuthClient(supabaseUrl, supabaseAnonKey)
      : null;
  }, [given, supabaseUrl, supabaseAnonKey]);

  const [state, setState] = useState<State>({
    status: client ? 'loading' : 'unconfigured',
    epoch: 0,
  });

  const apply = useCallback((session: AuthSession | null) => {
    const status: AuthStatus = session ? 'signed_in' : 'signed_out';
    setState((previous) =>
      previous.status === status
        ? previous
        : { status, epoch: previous.epoch + 1 },
    );
  }, []);

  useEffect(() => {
    if (!client) return;
    let active = true;
    client
      .getSession()
      .then((session) => active && apply(session))
      .catch(() => active && apply(null));
    const unsubscribe = client.onChange((session) => active && apply(session));
    return () => {
      active = false;
      unsubscribe();
    };
  }, [client, apply]);

  const signOut = useCallback(async () => {
    await client?.signOut();
    apply(null);
  }, [client, apply]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<SignInResult> => {
      if (!client) return { ok: false, reason: 'unavailable' };
      const result = await client.signIn(email, password);
      if (result.ok) apply(await client.getSession());
      return result;
    },
    [client, apply],
  );

  const value = useMemo<AuthContextValue>(
    () => ({ status: state.status, signIn, signOut }),
    [state.status, signIn, signOut],
  );

  return (
    <AuthContext.Provider value={value}>
      <ApiClientProvider
        key={state.epoch}
        baseUrl={props.baseUrl}
        getToken={async () => (await client?.getSession())?.accessToken ?? null}
        onUnauthorized={() => void signOut()}
        {...(props.fetch ? { fetch: props.fetch } : {})}
      >
        {props.children}
      </ApiClientProvider>
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) {
    throw new Error('useAuth needs an AuthProvider above it');
  }
  return value;
}

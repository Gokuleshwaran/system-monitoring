// The browser's view of authentication (E8-4). Supabase sits behind this small interface so screens and tests never
// touch it directly. A session exposes only the access token: the refresh token stays inside the Supabase client.
export interface AuthSession {
  readonly accessToken: string;
}

export type SignInResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'invalid_credentials' | 'unavailable';
    };

export interface AuthClient {
  /** The current session, refreshed when it has expired; null when signed out. */
  getSession(): Promise<AuthSession | null>;
  /** Called on sign-in, sign-out and token refresh. Returns the unsubscribe function. */
  onChange(listener: (session: AuthSession | null) => void): () => void;
  signIn(email: string, password: string): Promise<SignInResult>;
  signOut(): Promise<void>;
}

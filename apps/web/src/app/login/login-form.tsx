'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useAuth } from '../../lib/auth';
import styles from './login.module.css';

// Sign in with email and password (E8-4). A failed attempt always shows the same message, whatever the reason, so the
// screen never says whether an address exists. The password is only held in the form field and sent to Supabase; it
// is never stored, logged or kept in state after the attempt.
export function LoginForm() {
  const { status, signIn } = useAuth();
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status === 'signed_in') router.replace('/');
  }, [status, router]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email') ?? '').trim();
    const password = String(data.get('password') ?? '');
    setPending(true);
    setError(null);
    const result = await signIn(email, password);
    setPending(false);
    if (result.ok) return;
    form.reset();
    setError(
      result.reason === 'invalid_credentials'
        ? 'The email or password is incorrect.'
        : 'Sign-in is not available right now. Try again in a moment.',
    );
  }

  return (
    <main id="main" className={styles.main}>
      <h1>Sign in</h1>
      {status === 'unconfigured' ? (
        <p role="alert">
          Sign-in is not configured for this deployment (the Supabase URL and
          public key are missing).
        </p>
      ) : (
        <form
          onSubmit={(event) => void onSubmit(event)}
          className={styles.form}
        >
          <label htmlFor="email">Email</label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
          {error !== null && <p role="alert">{error}</p>}
          <button type="submit" disabled={pending || status === 'loading'}>
            {pending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      )}
    </main>
  );
}

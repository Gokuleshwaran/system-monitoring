'use client';

// The guard of every dashboard page (E8-4). Nothing of a page renders until there is a session AND the API has
// answered `/me`: a signed-out visitor is sent to the login page, a disabled profile (403 forbidden) gets a clear
// message and no page, and any other failure is shown with its request id. This is only a convenience: the API
// enforces access on every request regardless of what the browser shows.
import { meContract } from '@smd/api-contracts';
import type { Me } from '@smd/api-contracts';
import { useRouter } from 'next/navigation';
import { createContext, useContext, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useApi } from '../api';
import { useAuth } from './provider';
import styles from './require-auth.module.css';

const MeContext = createContext<Me | null>(null);

/** The signed-in user (id, role, display name). Only available below `RequireAuth`. */
export function useCurrentMe(): Me {
  const me = useContext(MeContext);
  if (me === null) throw new Error('useCurrentMe needs RequireAuth above it');
  return me;
}

function Notice(props: { children: ReactNode; alert?: boolean }) {
  return (
    <main id="main" className={styles.notice}>
      <p role={props.alert ? 'alert' : 'status'}>{props.children}</p>
    </main>
  );
}

function MeGate({ children }: { children: ReactNode }) {
  const { signOut } = useAuth();
  const me = useApi(meContract, {});

  if (me.error) {
    if (me.error.code === 'forbidden') {
      return (
        <Notice alert>
          Your account has no access to the dashboard. It may be disabled; ask
          an administrator.{' '}
          <button type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        </Notice>
      );
    }
    return (
      <Notice alert>
        Your account could not be loaded
        {me.error.requestId ? ` (request ${me.error.requestId})` : ''}.{' '}
        <button type="button" onClick={() => void me.mutate()}>
          Try again
        </button>
      </Notice>
    );
  }
  if (!me.data) return <Notice>Loading your account…</Notice>;
  return <MeContext.Provider value={me.data}>{children}</MeContext.Provider>;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (status === 'signed_out') router.replace('/login');
  }, [status, router]);

  if (status === 'loading') return <Notice>Checking your session…</Notice>;
  if (status === 'unconfigured') {
    return (
      <Notice alert>
        Sign-in is not configured for this deployment (the Supabase URL and
        public key are missing).
      </Notice>
    );
  }
  if (status === 'signed_out') return <Notice>Redirecting to sign in…</Notice>;
  return <MeGate>{children}</MeGate>;
}

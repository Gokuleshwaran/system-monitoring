// Renders a tree as a signed-in user of a given role (E8-5 tests): a fake auth session and a fake `/me` answer, under
// the same providers and guard as the app.
import { mockMe } from '@smd/api-contracts';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AuthProvider, RequireAuth } from '../lib/auth';
import { createFakeAuth } from '../lib/auth/fake-auth';
import type { FakeAuth } from '../lib/auth/fake-auth';

export function renderSignedIn(
  ui: ReactNode,
  options: { role: 'viewer' | 'admin'; displayName?: string | null } = {
    role: 'viewer',
  },
): { auth: FakeAuth; view: RenderResult } {
  const auth = createFakeAuth({ session: { accessToken: 'tok' } });
  const me = {
    ...mockMe,
    role: options.role,
    display_name:
      options.displayName === undefined ? 'Test User' : options.displayName,
  };
  const fetchImpl = (async () =>
    new Response(JSON.stringify(me), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
  const view = render(
    <AuthProvider
      baseUrl="https://api.example.com"
      authClient={auth}
      fetch={fetchImpl}
    >
      <RequireAuth>{ui}</RequireAuth>
    </AuthProvider>,
  );
  return { auth, view };
}

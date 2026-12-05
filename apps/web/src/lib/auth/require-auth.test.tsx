// @vitest-environment jsdom
import { mockMe } from '@smd/api-contracts';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './provider';
import { RequireAuth, useCurrentMe } from './require-auth';
import { createFakeAuth } from './fake-auth';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

beforeEach(() => replace.mockReset());
afterEach(cleanup);

const problem = (code: string, status: number) =>
  new Response(
    JSON.stringify({
      type: `urn:smd:problem:${code}`,
      title: 'Problem',
      status,
      detail: 'Not allowed',
      instance: '/api/v1/me',
      code,
      request_id: 'req-77',
      retryable: false,
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );

function setup(
  options: {
    session?: boolean;
    me?: () => Response;
    configured?: boolean;
  } = {},
) {
  const auth = createFakeAuth({
    session: options.session === false ? null : { accessToken: 'tok-abc' },
  });
  const requests: Array<{ url: string; authorization: string | undefined }> =
    [];
  const fetchImpl = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    requests.push({
      url: String(url),
      authorization: (init?.headers as Record<string, string> | undefined)?.[
        'Authorization'
      ],
    });
    return (
      options.me?.() ??
      new Response(JSON.stringify(mockMe), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;

  function Page() {
    const me = useCurrentMe();
    return <p>page for {me.role}</p>;
  }
  const view = render(
    <AuthProvider
      baseUrl="https://api.example.com"
      {...(options.configured === false ? {} : { authClient: auth })}
      fetch={fetchImpl}
    >
      <RequireAuth>
        <Page />
      </RequireAuth>
    </AuthProvider>,
  );
  return { auth, requests, view };
}

describe('RequireAuth', () => {
  it('shows the page only after the session and /me are known, and sends the token as a Bearer', async () => {
    const { requests } = setup();
    expect(screen.queryByText(/page for/)).toBeNull();
    await screen.findByText(`page for ${mockMe.role}`);
    expect(requests[0]?.url).toBe('https://api.example.com/api/v1/me');
    expect(requests[0]?.authorization).toBe('Bearer tok-abc');
  });

  it('sends a signed-out visitor to the login page and never renders the page or calls the API', async () => {
    const { requests } = setup({ session: false });
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'));
    expect(screen.queryByText(/page for/)).toBeNull();
    expect(requests).toEqual([]);
  });

  it('says so when sign-in is not configured and renders no page', async () => {
    setup({ configured: false });
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /not configured/,
    );
    expect(screen.queryByText(/page for/)).toBeNull();
  });

  it('refuses a disabled profile (403 forbidden): clear message, no page', async () => {
    setup({ me: () => problem('forbidden', 403) });
    expect((await screen.findByRole('alert')).textContent).toMatch(/no access/);
    expect(screen.queryByText(/page for/)).toBeNull();
  });

  it('signs out when the API says the session is invalid (401 session_invalid)', async () => {
    const { auth } = setup({ me: () => problem('session_invalid', 401) });
    await waitFor(() => expect(auth.signOutCalls).toBe(1));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'));
    expect(screen.queryByText(/page for/)).toBeNull();
  });

  it('shows another failure with its request id and a retry button', async () => {
    setup({ me: () => problem('internal_error', 500) });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('req-77');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('drops the page when the session ends (sign-out while viewing)', async () => {
    const { auth } = setup();
    await screen.findByText(`page for ${mockMe.role}`);
    auth.set(null);
    await waitFor(() => expect(screen.queryByText(/page for/)).toBeNull());
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'));
  });
});

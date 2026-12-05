// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../../lib/auth';
import { createFakeAuth } from '../../lib/auth/fake-auth';
import type { SignInResult } from '../../lib/auth';
import { LoginForm } from './login-form';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

beforeEach(() => replace.mockReset());
afterEach(cleanup);

function setup(result: SignInResult = { ok: true }, configured = true) {
  const auth = createFakeAuth({ signIn: () => result });
  render(
    <AuthProvider
      baseUrl="https://api.example.com"
      {...(configured ? { authClient: auth } : {})}
    >
      <LoginForm />
    </AuthProvider>,
  );
  return auth;
}

async function submit(email: string, password: string) {
  await screen.findByRole('button', { name: 'Sign in' });
  fireEvent.change(screen.getByLabelText('Email'), {
    target: { value: email },
  });
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: password },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('LoginForm', () => {
  it('signs in and goes to the dashboard', async () => {
    const auth = setup();
    await submit(' admin@example.com ', 'pw-1');
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    expect(auth.signInCalls).toEqual([
      { email: 'admin@example.com', password: 'pw-1' },
    ]);
  });

  it('shows one message for wrong credentials and clears the password field', async () => {
    setup({ ok: false, reason: 'invalid_credentials' });
    await submit('a@b.co', 'wrong-pw');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The email or password is incorrect.',
    );
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe(
      '',
    );
    expect(replace).not.toHaveBeenCalled();
  });

  it('says when sign-in is unavailable, without blaming the credentials', async () => {
    setup({ ok: false, reason: 'unavailable' });
    await submit('a@b.co', 'pw');
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /not available/,
    );
  });

  it('labels its fields and sets autocomplete for password managers', async () => {
    setup();
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.getByLabelText('Email').getAttribute('autocomplete')).toBe(
      'username',
    );
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe(
      'current-password',
    );
  });

  it('shows a notice instead of a form when sign-in is not configured', async () => {
    setup({ ok: true }, false);
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /not configured/,
    );
    expect(screen.queryByLabelText('Password')).toBeNull();
  });
});

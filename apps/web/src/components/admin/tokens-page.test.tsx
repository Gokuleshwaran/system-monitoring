// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { problem, renderOver } from './harness';
import { TokensPage } from './tokens-page';

const T0 = '2026-12-03T10:00:00.000Z';
const item = (patch: Record<string, unknown> = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  label: 'build server',
  bound_cidr: '192.0.2.0/24',
  created_at: T0,
  expires_at: '2026-12-04T10:00:00.000Z',
  used_at: null,
  used_by_agent_id: null,
  status: 'valid',
  created_by: {
    user_id: '22222222-2222-4222-8222-222222222222',
    display_name: 'Ada',
  },
  ...patch,
});
const SECRET = 'smdt_SECRETVALUE0123456789';

beforeEach(() => {
  Object.assign(navigator, {
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});
afterEach(cleanup);

function open(
  overrides: { list?: unknown; issue?: unknown; revoke?: unknown } = {},
) {
  return renderOver(<TokensPage />, (id) => {
    if (id === 'M2')
      return (
        overrides.list ?? {
          items: [
            item(),
            item({
              id: '33333333-3333-4333-8333-333333333333',
              label: 'old',
              status: 'used',
            }),
          ],
          next_cursor: null,
        }
      );
    if (id === 'M1')
      return (
        overrides.issue ?? {
          id: '44444444-4444-4444-8444-444444444444',
          token: SECRET,
          expires_at: '2026-12-04T10:00:00.000Z',
          label: 'x',
          bound_cidr: '192.0.2.0/24',
          created_at: T0,
        }
      );
    return overrides.revoke ?? item({ status: 'expired' });
  });
}

describe('creating a token', () => {
  it('sends the expiry, label and network and shows the token once, with copy', async () => {
    const { last } = open();
    fireEvent.change(screen.getByLabelText('Label (optional)'), {
      target: { value: 'x' },
    });
    fireEvent.change(screen.getByLabelText('Network the agent may use'), {
      target: { value: '192.0.2.0/24' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    const secret = await screen.findByLabelText('Enrollment token');
    expect((secret as HTMLInputElement).value).toBe(SECRET);
    expect(last('M1')?.body).toEqual({
      expires_in_hours: 24,
      label: 'x',
      bound_cidr: '192.0.2.0/24',
    });
    expect(screen.getByText(/Shown only once/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByText('Copied to the clipboard.');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(SECRET);
    fireEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByDisplayValue(SECRET)).toBeNull(); // gone for good
  });

  it('does not put the token anywhere the page keeps data', async () => {
    open();
    fireEvent.change(screen.getByLabelText('Network the agent may use'), {
      target: { value: '192.0.2.0/24' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    await screen.findByLabelText('Enrollment token');
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET);
    expect(window.location.href).not.toContain(SECRET);
  });

  it('refuses a missing or invalid network and an invalid expiry, and sends nothing', async () => {
    const { calls } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Valid for (hours)'), {
      target: { value: '999' },
    });
    fireEvent.change(screen.getByLabelText('Network the agent may use'), {
      target: { value: 'not-a-network' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    await screen.findByText(/Enter whole hours from 1 to 168/);
    expect(calls.some((c) => c.id === 'M1')).toBe(false);
  });

  it('shows the request id of a failure', async () => {
    open({ issue: problem('internal_error', 500) });
    fireEvent.change(screen.getByLabelText('Network the agent may use'), {
      target: { value: '192.0.2.0/24' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    expect(
      (await screen.findByText(/Could not create the token/)).textContent,
    ).toContain('req-9');
    expect(screen.queryByLabelText('Enrollment token')).toBeNull();
  });
});

describe('the token list', () => {
  it('lists tokens without any secret and offers revoke only for a valid one', async () => {
    open();
    const row = (await screen.findByText('build server')).closest('tr');
    const old = screen.getByText('old').closest('tr');
    if (!row || !old) throw new Error('no rows');
    expect(within(row).getByRole('button', { name: 'Revoke' })).toBeTruthy();
    expect(within(old).queryByRole('button', { name: 'Revoke' })).toBeNull();
    expect(document.body.textContent).not.toContain('smdt_');
  });

  it('asks before revoking, and revokes the chosen token', async () => {
    const { last } = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    expect(last('M3')).toBeUndefined(); // nothing yet
    const dialog = screen.getByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Revoke token' }),
    );
    await waitFor(() =>
      expect(last('M3')?.params).toEqual({
        id: '11111111-1111-4111-8111-111111111111',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('cancels without calling the API, and shows a failure inside the dialog', async () => {
    const { last } = open({ revoke: problem('enrollment_token_used', 409) });
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Cancel',
      }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(last('M3')).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Revoke token',
      }),
    );
    expect(
      (await within(screen.getByRole('dialog')).findByRole('alert'))
        .textContent,
    ).toContain('req-9');
  });

  it('filters by state and pages', async () => {
    const { last } = open({ list: { items: [item()], next_cursor: 'c2' } });
    await screen.findByText('build server');
    fireEvent.change(screen.getByLabelText('State'), {
      target: { value: 'used' },
    });
    await waitFor(() =>
      expect(last('M2')?.query).toMatchObject({ status: 'used' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await waitFor(() =>
      expect(last('M2')?.query).toMatchObject({ cursor: 'c2' }),
    );
  });
});

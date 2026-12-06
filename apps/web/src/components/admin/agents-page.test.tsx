// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentsPage } from './agents-page';
import { problem, renderOver } from './harness';

const agent = (patch: Record<string, unknown> = {}) => ({
  agent_id: '55555555-5555-4555-8555-555555555555',
  status: 'active',
  enrolled_at: '2026-12-01T10:00:00.000Z',
  credential_rotated_at: null,
  revoked_at: null,
  agent_version: '1.4.2',
  last_seen_at: '2026-12-03T10:00:00.000Z',
  machine_ip: '192.0.2.10',
  bound_cidr: '192.0.2.0/24',
  rotation: 'none',
  ...patch,
});
const CRED = 'smdc_NEWCREDENTIAL987654321';

beforeEach(() => {
  Object.assign(navigator, {
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});
afterEach(cleanup);

function open(overrides: { action?: () => unknown } = {}) {
  return renderOver(<AgentsPage />, (id) => {
    if (id === 'M4')
      return {
        items: [
          agent(),
          agent({
            agent_id: '66666666-6666-4666-8666-666666666666',
            status: 'revoked',
            machine_ip: null,
            rotation: 'none',
          }),
        ],
        next_cursor: null,
      };
    if (overrides.action) return overrides.action();
    if (id === 'M6')
      return {
        agent_id: 'a',
        credential: CRED,
        credential_rotated_at: '2026-12-03T10:05:00.000Z',
      };
    if (id === 'M7')
      return {
        agent_id: 'a',
        rotation: 'requested',
        rotation_requested_at: '2026-12-03T10:05:00.000Z',
      };
    return {
      agent_id: 'a',
      status: 'revoked',
      revoked_at: '2026-12-03T10:05:00.000Z',
    };
  });
}

describe('agents', () => {
  it('lists agents with a link to the machine, and actions only for an active agent', async () => {
    open();
    const link = await screen.findByRole('link', { name: '192.0.2.10' });
    expect(link.getAttribute('href')).toBe('/machines/192.0.2.10');
    const revoked = screen.getByText('none (revoked)').closest('tr');
    if (!revoked) throw new Error('no row');
    expect(within(revoked).queryByRole('button')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1);
  });

  it('asks before revoking and then revokes by the machine address', async () => {
    const { last } = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    expect(last('M5')).toBeUndefined();
    expect(screen.getByRole('dialog').textContent).toContain(
      'rejected at once',
    );
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Revoke agent',
      }),
    );
    await screen.findByText(/was revoked and the address is free/);
    expect(last('M5')?.params).toEqual({ ip: '192.0.2.10' });
  });

  it('rotates now and shows the new credential once, never in the list afterwards', async () => {
    const { last } = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate now' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Rotate now',
      }),
    );
    const secret = await screen.findByLabelText(
      'New credential for 192.0.2.10',
    );
    expect((secret as HTMLInputElement).value).toBe(CRED);
    expect(last('M6')?.params).toEqual({ ip: '192.0.2.10' });
    fireEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByDisplayValue(CRED)).toBeNull();
    expect(document.body.textContent).not.toContain(CRED);
  });

  it('asks the agent to rotate without showing any secret', async () => {
    const { last } = open();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Ask to rotate' }),
    );
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Ask to rotate',
      }),
    );
    await screen.findByText(/was asked to rotate its credential/);
    expect(last('M7')?.params).toEqual({ ip: '192.0.2.10' });
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows the request id of a failed action inside the dialog and keeps the agent', async () => {
    open({ action: () => problem('internal_error', 500) });
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Revoke agent',
      }),
    );
    expect(
      (await within(screen.getByRole('dialog')).findByRole('alert'))
        .textContent,
    ).toContain('req-9');
    await waitFor(() =>
      expect(screen.getByRole('link', { name: '192.0.2.10' })).toBeTruthy(),
    );
  });
});

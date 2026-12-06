// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditPage } from './audit-page';
import { problem, renderOver } from './harness';

afterEach(cleanup);

const event = (patch: Record<string, unknown> = {}) => ({
  id: 1,
  occurred_at: '2026-12-03T10:00:00.000Z',
  actor_type: 'user',
  actor_user_id: '77777777-7777-4777-8777-777777777777',
  actor_agent_id: null,
  action: 'enrollment_token.issued',
  machine_ip: null,
  request_id: 'req-abc',
  details: { bound_cidr: '192.0.2.0/24' },
  ...patch,
});

const open = (
  list: (q: Record<string, unknown>) => unknown = () => ({
    items: [event()],
    next_cursor: null,
  }),
) => renderOver(<AuditPage />, (_id, call) => list(call.query));

describe('audit log', () => {
  it('lists events with the request id and the details', async () => {
    open();
    const item = (await screen.findByText('enrollment_token.issued')).closest(
      'li',
    );
    if (!item) throw new Error('no item');
    expect(within(item).getByText(/Request id: req-abc/)).toBeTruthy();
    expect(within(item).getByText('192.0.2.0/24')).toBeTruthy();
    expect(item.textContent).toContain('user 77777777');
  });

  it('sends valid filters and holds back malformed ones', async () => {
    const { calls, last } = open();
    await screen.findByText('enrollment_token.issued');
    fireEvent.change(screen.getByLabelText('Action'), {
      target: { value: 'agent.enrolled' },
    });
    fireEvent.change(screen.getByLabelText('Machine IP'), {
      target: { value: '192.0.2.10' },
    });
    fireEvent.change(screen.getByLabelText('Actor'), {
      target: { value: 'agent' },
    });
    await waitFor(() =>
      expect(last('M8')?.query).toMatchObject({
        action: 'agent.enrolled',
        machine_ip: '192.0.2.10',
        actor_type: 'agent',
      }),
    );
    fireEvent.change(screen.getByLabelText('Action'), {
      target: { value: 'Not An Action' },
    });
    fireEvent.change(screen.getByLabelText('Machine IP'), {
      target: { value: 'nope' },
    });
    await screen.findByText(/action filter is not sent/);
    await screen.findByText(/machine filter is not sent/);
    // The malformed values were never sent (a repeated filter combination may come from the cache).
    expect(
      calls.some(
        (c) =>
          c.query['action'] === 'Not An Action' ||
          c.query['machine_ip'] === 'nope',
      ),
    ).toBe(false);
  });

  it('pages, and has an empty state and an error with the request id', async () => {
    const { last } = open((q) =>
      q['cursor'] === 'c2'
        ? { items: [], next_cursor: null }
        : { items: [event()], next_cursor: 'c2' },
    );
    await screen.findByText('enrollment_token.issued');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('No events match these filters.');
    expect(last('M8')?.query).toMatchObject({ cursor: 'c2' });
    cleanup();
    open(() => problem('internal_error', 500));
    expect((await screen.findByRole('alert')).textContent).toContain('req-9');
  });
});

// @vitest-environment jsdom
import { mockMachineList } from '@smd/api-contracts';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiProblem } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import { ApiClientProvider } from '../../lib/api';
import { MachineInventory } from './machine-inventory';

afterEach(cleanup);

type Query = Record<string, unknown>;

function setup(answer: (query: Query) => unknown) {
  const queries: Query[] = [];
  const client = {
    async request(_contract: unknown, options?: { query?: Query }) {
      const query = options?.query ?? {};
      queries.push(query);
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as ApiClient;
  const wrap = (ui: ReactNode) => (
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      {ui}
    </ApiClientProvider>
  );
  render(wrap(<MachineInventory />));
  return { queries };
}

describe('MachineInventory', () => {
  it('lists machines with a link by IP and the derived status as text', async () => {
    setup(() => mockMachineList);
    const link = await screen.findByRole('link', { name: '192.0.2.10' });
    expect(link.getAttribute('href')).toBe('/machines/192.0.2.10');
    const row = link.closest('tr');
    if (!row) throw new Error('no row');
    expect(within(row).getByText('Online')).toBeTruthy();
    expect(within(row).getByText('web-01')).toBeTruthy();
    expect(within(row).getByText('12.5 %')).toBeTruthy();
  });

  it('shows unavailable values as n/a, never as 0, and marks a replaced machine in text', async () => {
    setup(() => mockMachineList);
    const link = await screen.findByRole('link', { name: '192.0.2.20' });
    const row = link.closest('tr');
    if (!row) throw new Error('no row');
    expect(within(row).getByText('Offline (replaced)')).toBeTruthy();
    expect(within(row).getByText('unknown')).toBeTruthy(); // no hostname
    expect(within(row).getAllByText('n/a')).toHaveLength(3);
    expect(within(row).queryByText('0.0 %')).toBeNull();
  });

  it('sends the status and OS filters and the search text to the API', async () => {
    const { queries } = setup(() => mockMachineList);
    await screen.findByRole('link', { name: '192.0.2.10' });
    fireEvent.change(screen.getByLabelText('Status'), {
      target: { value: 'offline' },
    });
    fireEvent.change(screen.getByLabelText('Operating system'), {
      target: { value: 'windows' },
    });
    fireEvent.change(screen.getByLabelText('Search by IP or hostname'), {
      target: { value: ' web ' },
    });
    await waitFor(() =>
      expect(queries.at(-1)).toMatchObject({
        status: 'offline',
        os_family: 'windows',
        q: 'web',
      }),
    );
  });

  it('pages with the cursor and goes back', async () => {
    const { queries } = setup((query) =>
      query['cursor'] === 'c2'
        ? { items: [], next_cursor: null }
        : { ...mockMachineList, next_cursor: 'c2' },
    );
    await screen.findByRole('link', { name: '192.0.2.10' });
    expect(
      (screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2');
    expect(queries.at(-1)).toMatchObject({ cursor: 'c2' });
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('Page 1');
    await screen.findByRole('link', { name: '192.0.2.10' });
  });

  it('explains an empty fleet and an empty filter result differently', async () => {
    setup(() => ({ items: [], next_cursor: null }));
    await screen.findByText(/No machines yet/);
    fireEvent.change(screen.getByLabelText('Status'), {
      target: { value: 'stale' },
    });
    await screen.findByText('No machine matches these filters.');
  });

  it('shows the request id of a failure and retries', async () => {
    let fail = true;
    setup(() =>
      fail
        ? new ApiProblem({
            code: 'internal_error',
            status: 500,
            message: 'Server error',
            requestId: 'req-123',
            retryable: false,
          })
        : mockMachineList,
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('req-123');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('link', { name: '192.0.2.10' });
  });
});

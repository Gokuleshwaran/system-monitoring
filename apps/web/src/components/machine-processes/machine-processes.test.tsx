// @vitest-environment jsdom
import {
  mockInventory,
  mockMachineDetail,
  mockTopProcesses,
} from '@smd/api-contracts';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientProvider, ApiProblem } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import { MachineScope } from '../machine-scope/machine-scope';
import { MachineProcesses } from './machine-processes';

let search = '';
const pathname = '/machines/192.0.2.10/processes';
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useParams: () => ({ ip: '192.0.2.10' }),
  usePathname: () => pathname,
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}));

beforeEach(() => {
  search = '';
  replace.mockReset();
});
afterEach(cleanup);

type Query = Record<string, unknown>;

function open(
  answers: {
    top?: unknown;
    inventory?: (query: Query) => unknown;
  } = {},
) {
  const calls: { id: string; query: Query }[] = [];
  const client = {
    async request(contract: { id: string }, args?: { query?: Query }) {
      if (contract.id === 'D2') return mockMachineDetail;
      const query = args?.query ?? {};
      calls.push({ id: contract.id, query });
      const answer =
        contract.id === 'D5'
          ? (answers.top ?? mockTopProcesses)
          : (answers.inventory?.(query) ?? mockInventory);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      <MachineScope>
        <MachineProcesses />
      </MachineScope>
    </ApiClientProvider>,
  );
  return {
    calls,
    last: (id: string) => calls.filter((c) => c.id === id).at(-1)?.query,
  };
}

const problem = (code: string, status: number, message = 'x') =>
  new ApiProblem({
    code,
    status,
    message,
    requestId: 'req-1',
    retryable: false,
  } as never);

describe('top processes', () => {
  it('shows the top by CPU and by memory and the privacy note', async () => {
    open();
    const cpu = await screen.findByLabelText('Top by CPU');
    expect(within(cpu).getByText('node')).toBeTruthy();
    expect(within(cpu).getByText('35.5 %')).toBeTruthy();
    expect(
      within(screen.getByLabelText('Top by memory')).getByText('postgres'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /Command lines, user names and environment variables are never read/,
      ),
    ).toBeTruthy();
  });

  it('shows an unreadable value as n/a, never 0', async () => {
    open({
      top: {
        ...mockTopProcesses,
        by_cpu: [
          { rank: 1, pid: 9, name: 'ghost', cpu_pct: null, mem_bytes: null },
        ],
      },
    });
    const row = (await screen.findByText('ghost')).closest('tr');
    if (!row) throw new Error('no row');
    expect(within(row).getAllByText('n/a')).toHaveLength(2);
  });

  it('says so when the machine has reported no process data', async () => {
    open({ top: problem('process_data_not_found', 404) });
    await screen.findByText(/has not reported any process data yet/);
  });

  it('shows the request id of another failure', async () => {
    open({ top: problem('internal_error', 500, 'Server error') });
    expect((await screen.findByRole('alert')).textContent).toContain('req-1');
  });

  it('puts the chosen view in the URL', async () => {
    open();
    await screen.findByLabelText('Top by CPU');
    fireEvent.click(screen.getByRole('button', { name: 'All processes' }));
    expect(replace).toHaveBeenCalledWith(
      '/machines/192.0.2.10/processes?view=all',
      { scroll: false },
    );
  });
});

describe('process inventory', () => {
  beforeEach(() => {
    search = 'view=all';
  });

  it('lists processes sorted by CPU, biggest first, with n/a for unknown values', async () => {
    const { last } = open();
    await screen.findByText('init');
    expect(last('D6')).toMatchObject({
      sort: 'cpu_pct',
      order: 'desc',
      limit: 25,
    });
    expect(screen.getByText(/2 processes, captured/)).toBeTruthy();
    const init = screen.getByText('init').closest('tr');
    if (!init) throw new Error('no row');
    expect(within(init).getByText('n/a')).toBeTruthy(); // no start time
    expect(within(init).getByText('0.0 %')).toBeTruthy(); // a real zero stays zero
  });

  it('sorts on the server, flips the direction and returns to the first page', async () => {
    const { last } = open();
    await screen.findByText('init');
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    await waitFor(() =>
      expect(last('D6')).toMatchObject({ sort: 'name', order: 'asc' }),
    );
    expect(
      screen
        .getByRole('columnheader', { name: /Name/ })
        .getAttribute('aria-sort'),
    ).toBe('ascending');
    fireEvent.click(screen.getByRole('button', { name: /Name/ }));
    await waitFor(() =>
      expect(last('D6')).toMatchObject({ sort: 'name', order: 'desc' }),
    );
  });

  it('pages with the cursor and goes back', async () => {
    const { last } = open({
      inventory: (q) =>
        q['cursor'] === 'c2'
          ? {
              ...mockInventory,
              items: [
                {
                  pid: 7,
                  name: 'second-page',
                  cpu_pct: 1,
                  mem_bytes: 1,
                  started_at: null,
                },
              ],
              next_cursor: null,
            }
          : { ...mockInventory, next_cursor: 'c2' },
    });
    await screen.findByText('init');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('second-page');
    expect(last('D6')).toMatchObject({ cursor: 'c2' });
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('init');
  });

  it('offers "Reload list" when the cursor has expired and returns to the first page', async () => {
    let expired = false;
    open({
      inventory: (q) => {
        if (q['cursor'] === 'c2' && expired)
          return problem('cursor_expired', 400);
        return { ...mockInventory, next_cursor: 'c2' };
      },
    });
    await screen.findByText('init');
    expired = true;
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('out of date');
    expect(screen.getByText('init')).toBeTruthy(); // the last good page stays visible
    fireEvent.click(within(alert).getByRole('button', { name: 'Reload list' }));
    await screen.findByText('Page 1');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('filters the rows of the page by name and says that is all it does', async () => {
    open();
    await screen.findByText('init');
    fireEvent.change(screen.getByLabelText('Filter this page by name'), {
      target: { value: 'NOD' },
    });
    expect(screen.queryByText('init')).toBeNull();
    expect(screen.getByText('node')).toBeTruthy();
    expect(screen.getByText(/only hides rows of the page shown/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Filter this page by name'), {
      target: { value: 'zzz' },
    });
    expect(
      screen.getByText(/No process on this page matches the filter/),
    ).toBeTruthy();
  });

  it('says so when the machine has no inventory yet', async () => {
    open({ inventory: () => problem('process_data_not_found', 404) });
    await screen.findByText(/has not reported a process inventory yet/);
  });
});

// @vitest-environment jsdom
import { mockMachineDetail, mockRecommendations } from '@smd/api-contracts';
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
import {
  AllRecommendations,
  MachineRecommendations,
} from './recommendations-pages';
import { parseState, resolvedQuery } from './recommendations-panel';

let search = '';
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useParams: () => ({ ip: '192.0.2.20' }),
  usePathname: () => '/recommendations',
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}));

beforeEach(() => {
  search = '';
  replace.mockReset();
});
afterEach(cleanup);

type Query = Record<string, unknown>;

function open(ui: 'all' | 'machine', list?: (query: Query) => unknown) {
  const calls: { id: string; query: Query; params: Record<string, unknown> }[] =
    [];
  const client = {
    async request(
      contract: { id: string },
      args?: { query?: Query; params?: Record<string, unknown> },
    ) {
      calls.push({
        id: contract.id,
        query: args?.query ?? {},
        params: args?.params ?? {},
      });
      if (contract.id === 'D2')
        return { ...mockMachineDetail, ip: '192.0.2.20' };
      const answer = list?.(args?.query ?? {}) ?? mockRecommendations;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      {ui === 'all' ? (
        <AllRecommendations />
      ) : (
        <MachineScope>
          <MachineRecommendations />
        </MachineScope>
      )}
    </ApiClientProvider>,
  );
  return { last: (id: string) => calls.filter((c) => c.id === id).at(-1) };
}

describe('state helpers', () => {
  it('parse the state and map it to the API filter', () => {
    expect(parseState('resolved')).toBe('resolved');
    expect(parseState('all')).toBe('all');
    for (const bad of [null, '', 'x']) expect(parseState(bad)).toBe('current');
    expect(resolvedQuery('current')).toBe('false');
    expect(resolvedQuery('resolved')).toBe('true');
    expect(resolvedQuery('all')).toBeUndefined();
  });
});

describe('recommendations', () => {
  it('lists the current recommendations of all machines (D10), advice only', async () => {
    const { last } = open('all');
    await screen.findByText('CPU has been above 95% for 5 minutes');
    expect(last('D10')?.query).toMatchObject({ resolved: 'false', limit: 25 });
    expect(screen.getByText(/advice only/)).toBeTruthy();
    expect(screen.getByText(/on 192\.0\.2\.20/)).toBeTruthy();
    // Advisory: nothing here can change a host.
    expect(
      screen.queryByRole('button', { name: /kill|stop|delete|fix|apply|run/i }),
    ).toBeNull();
  });

  it('lists those of one machine (D11)', async () => {
    const { last } = open('machine');
    await screen.findByText('CPU has been above 95% for 5 minutes');
    expect(last('D11')?.params).toEqual({ ip: '192.0.2.20' });
  });

  it('shows the values behind it, its history and the triggering alert', async () => {
    open('all');
    await screen.findByText('Check the top processes for a runaway task.');
    const item = screen
      .getByText('CPU has been above 95% for 5 minutes')
      .closest('li');
    if (!item) throw new Error('no item');
    expect(within(item).getByText('97.10')).toBeTruthy();
    expect(within(item).getByText('node')).toBeTruthy();
    expect(
      within(item).getByText(/Created 2026-12-03 09:30:05 UTC/),
    ).toBeTruthy();
    expect(within(item).getByText(/triggered by alert 7/)).toBeTruthy();
    expect(
      within(item)
        .getByRole('link', { name: 'Open machine 192.0.2.20' })
        .getAttribute('href'),
    ).toBe('/machines/192.0.2.20');
  });

  it('shows resolved ones as history', async () => {
    search = 'state=resolved';
    const { last } = open('all', () => ({
      items: [
        {
          ...mockRecommendations.items[0],
          resolved_at: '2026-12-03T10:00:00.000Z',
        },
      ],
      next_cursor: null,
    }));
    await screen.findByText(/Resolved 2026-12-03 10:00:00 UTC/);
    expect(last('D10')?.query).toMatchObject({ resolved: 'true' });
  });

  it('writes the chosen state to the URL', async () => {
    open('all');
    await screen.findByText('CPU has been above 95% for 5 minutes');
    fireEvent.change(screen.getByLabelText('Show'), {
      target: { value: 'all' },
    });
    expect(replace).toHaveBeenLastCalledWith('/recommendations?state=all', {
      scroll: false,
    });
    fireEvent.change(screen.getByLabelText('Show'), {
      target: { value: 'current' },
    });
    expect(replace).toHaveBeenLastCalledWith('/recommendations', {
      scroll: false,
    });
  });

  it('has an empty state for each view, and shows the request id of a failure', async () => {
    open('all', () => ({ items: [], next_cursor: null }));
    await screen.findByText(/Nothing needs attention/);
    cleanup();
    search = 'state=resolved';
    open('all', () => ({ items: [], next_cursor: null }));
    await screen.findByText('No resolved recommendations yet.');
    cleanup();
    open(
      'all',
      () =>
        new ApiProblem({
          code: 'internal_error',
          status: 500,
          message: 'x',
          requestId: 'req-8',
          retryable: false,
        } as never),
    );
    expect((await screen.findByRole('alert')).textContent).toContain('req-8');
  });

  it('pages with the cursor', async () => {
    const { last } = open('all', (q) =>
      q['cursor'] === 'c2'
        ? { items: [], next_cursor: null }
        : { ...mockRecommendations, next_cursor: 'c2' },
    );
    await screen.findByText('CPU has been above 95% for 5 minutes');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() =>
      expect(last('D10')?.query).toMatchObject({ cursor: 'c2' }),
    );
    await screen.findByText('Page 2');
  });
});

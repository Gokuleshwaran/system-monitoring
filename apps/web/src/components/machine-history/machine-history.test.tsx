// @vitest-environment jsdom
import { mockMachineDetail, mockMetricsHistory } from '@smd/api-contracts';
import type { MachineDetail } from '@smd/api-contracts';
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
import { MachineTabs } from '../machine-scope/machine-tabs';
import { MachineHistory } from './machine-history';

let search = '';
let pathname = '/machines/192.0.2.10/history';
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useParams: () => ({ ip: '192.0.2.10' }),
  usePathname: () => pathname,
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}));

vi.mock('../../lib/auth', () => ({
  useCurrentMe: () => ({ user_id: 'u', role: 'viewer', display_name: 'T' }),
}));

beforeEach(() => {
  search = '';
  pathname = '/machines/192.0.2.10/history';
  replace.mockReset();
});
afterEach(cleanup);

function open(
  options: { history?: unknown; machine?: Partial<MachineDetail> } = {},
) {
  const queries: Record<string, unknown>[] = [];
  const client = {
    async request(
      contract: { id: string },
      args?: { query?: Record<string, unknown> },
    ) {
      if (contract.id === 'D2')
        return { ...mockMachineDetail, ...options.machine };
      queries.push(args?.query ?? {});
      const answer = options.history ?? mockMetricsHistory;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      <MachineScope>
        <MachineTabs />
        <MachineHistory />
      </MachineScope>
    </ApiClientProvider>,
  );
  return { queries };
}

describe('MachineHistory', () => {
  it('reads the range from the URL and marks it as pressed', async () => {
    search = 'range=7d';
    const { queries } = open();
    await screen.findByLabelText('CPU usage');
    expect(queries).toEqual([{ range: '7d' }]);
    const group = within(screen.getByRole('group', { name: 'Time range' }));
    expect(
      group.getByRole('button', { name: '7d' }).getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      group.getByRole('button', { name: '1h' }).getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('uses one hour for a missing or unknown range', async () => {
    search = 'range=2h';
    const { queries } = open();
    await screen.findByLabelText('CPU usage');
    expect(queries).toEqual([{ range: '1h' }]);
  });

  it('writes a chosen range to the URL', async () => {
    open();
    await screen.findByLabelText('CPU usage');
    fireEvent.click(screen.getByRole('button', { name: '6h' }));
    expect(replace).toHaveBeenCalledWith(
      '/machines/192.0.2.10/history?range=6h',
      { scroll: false },
    );
  });

  it('draws a chart with a text alternative per metric and states the bucket size', async () => {
    open();
    const cpu = await screen.findByLabelText('CPU usage');
    expect(
      within(cpu).getByText(/latest 12.0 %, lowest 10.0 %, highest 12.0 %/),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText('Memory used')).getByText(/latest 41.0 %/),
    ).toBeTruthy();
    expect(screen.getByText(/average of 5 min \(raw samples\)/)).toBeTruthy();
    // The mock has no disk or network data: said so, not drawn as zero.
    expect(
      within(screen.getByLabelText('Disk read')).getByText(
        /no data in the last hour/,
      ),
    ).toBeTruthy();
  });

  it('marks where the address changed inside the window', async () => {
    open({
      machine: {
        ip_history: [
          {
            assigned_at: '2026-12-03T10:07:00.000Z' as never,
            ended_at: null,
            reason: 'ip_change',
            previous_ip: '192.0.2.7' as never,
          },
        ],
      },
    });
    const cpu = await screen.findByLabelText('CPU usage');
    expect(
      within(cpu).getByText(/address changed at 2026-12-03 10:07:00 UTC/),
    ).toBeTruthy();
  });

  it('says so when the window has no data', async () => {
    open({ history: { ...mockMetricsHistory, points: [] } });
    const cpu = await screen.findByLabelText('CPU usage');
    expect(within(cpu).getByText(/no data in the last hour/)).toBeTruthy();
  });

  it('shows the request id of a failure and retries', async () => {
    let fail = true;
    const failure = new ApiProblem({
      code: 'internal_error',
      status: 500,
      message: 'Server error',
      requestId: 'req-77',
      retryable: false,
    });
    const client = {
      async request(contract: { id: string }) {
        if (contract.id === 'D2') return mockMachineDetail;
        if (fail) throw failure;
        return mockMetricsHistory;
      },
    } as unknown as ApiClient;
    render(
      <ApiClientProvider baseUrl="https://api.example.com" client={client}>
        <MachineScope>
          <MachineHistory />
        </MachineScope>
      </ApiClientProvider>,
    );
    expect((await screen.findByRole('alert')).textContent).toContain('req-77');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByLabelText('CPU usage');
  });

  it('lists the machine pages and marks the current one', async () => {
    open();
    const nav = await screen.findByRole('navigation', {
      name: 'Machine pages',
    });
    await waitFor(() =>
      expect(within(nav).getByRole('link', { name: 'History' })).toBeTruthy(),
    );
    expect(
      within(nav)
        .getByRole('link', { name: 'History' })
        .getAttribute('aria-current'),
    ).toBe('page');
    const overview = within(nav).getByRole('link', { name: 'Overview' });
    expect(overview.getAttribute('aria-current')).toBeNull();
    expect(overview.getAttribute('href')).toBe('/machines/192.0.2.10');
  });
});

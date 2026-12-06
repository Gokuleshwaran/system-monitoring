// @vitest-environment jsdom
import {
  mockAlertRules,
  mockAlerts,
  mockMachineDetail,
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
import { AllAlerts, MachineAlerts } from './alerts-pages';

let search = '';
let role: 'admin' | 'viewer' = 'admin';
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useParams: () => ({ ip: '192.0.2.20' }),
  usePathname: () => '/alerts',
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('../../lib/auth', () => ({
  useCurrentMe: () => ({ user_id: 'u', role, display_name: 'T' }),
}));

beforeEach(() => {
  search = '';
  role = 'admin';
  replace.mockReset();
});
afterEach(cleanup);

type Query = Record<string, unknown>;
interface Call {
  id: string;
  query: Query;
  params: Record<string, unknown>;
}

function open(
  ui: 'all' | 'machine',
  answers: { list?: (query: Query) => unknown; ack?: () => unknown } = {},
) {
  const calls: Call[] = [];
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
      if (contract.id === 'D12') return mockAlertRules;
      const answer =
        contract.id === 'D9'
          ? (answers.ack?.() ?? mockAlerts.items[0])
          : (answers.list?.(args?.query ?? {}) ?? mockAlerts);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      {ui === 'all' ? (
        <AllAlerts />
      ) : (
        <MachineScope>
          <MachineAlerts />
        </MachineScope>
      )}
    </ApiClientProvider>,
  );
  const last = (id: string) => calls.filter((c) => c.id === id).at(-1);
  return { calls, last };
}

const problem = (code: string, status: number) =>
  new ApiProblem({
    code,
    status,
    message: 'nope',
    requestId: 'req-3',
    retryable: false,
  } as never);

describe('alert list', () => {
  it('lists the active alerts of one machine (D8) with severity and state as text', async () => {
    const { last } = open('machine');
    const item = (await screen.findByText('cpu_high')).closest('li');
    if (!item) throw new Error('no item');
    expect(within(item).getByText('CRITICAL')).toBeTruthy();
    expect(within(item).getByText('open')).toBeTruthy();
    expect(last('D8')?.params).toEqual({ ip: '192.0.2.20' });
    expect(last('D8')?.query).toMatchObject({ status: 'active', limit: 25 });
  });

  it('lists alerts of all machines (D7) and names the machine', async () => {
    const { last } = open('all');
    await screen.findByText(/on 192\.0\.2\.20/);
    expect(last('D7')).toBeTruthy();
  });

  it('shows the triggering values, the current thresholds and the timeline in the detail', async () => {
    open('all');
    await screen.findByText('cpu_high');
    const detail = screen.getByText('Values that triggered it').parentElement;
    if (!detail) throw new Error('no detail');
    expect(within(detail).getByText('97.10')).toBeTruthy();
    expect(within(detail).getByText('300')).toBeTruthy();
    await waitFor(() =>
      expect(
        within(detail).getByText(
          /warning 85.0, critical 95.0, sustained 300 s/,
        ),
      ).toBeTruthy(),
    );
    expect(
      within(detail).getByText(/Opened 2026-12-03 09:30:00 UTC/),
    ).toBeTruthy();
  });

  it('says so when no alert matches and shows the request id of a failure', async () => {
    open('all', { list: () => ({ items: [], next_cursor: null }) });
    await screen.findByText('No alerts match these filters.');
    cleanup();
    open('all', { list: () => problem('internal_error', 500) });
    expect((await screen.findByRole('alert')).textContent).toContain('req-3');
  });

  it('pages with the cursor and goes back', async () => {
    const { last } = open('all', {
      list: (q) =>
        q['cursor'] === 'c2'
          ? { items: [], next_cursor: null }
          : { ...mockAlerts, next_cursor: 'c2' },
    });
    await screen.findByText('cpu_high');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2');
    expect(last('D7')?.query).toMatchObject({ cursor: 'c2' });
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('Page 1');
  });
});

describe('filters', () => {
  it('write the filters to the URL and drop the default state', async () => {
    open('all');
    await screen.findByText('cpu_high');
    fireEvent.change(screen.getByLabelText('State'), {
      target: { value: 'cleared' },
    });
    expect(replace).toHaveBeenLastCalledWith('/alerts?status=cleared', {
      scroll: false,
    });
    fireEvent.change(screen.getByLabelText('Severity'), {
      target: { value: 'critical' },
    });
    expect(replace).toHaveBeenLastCalledWith('/alerts?severity=critical', {
      scroll: false,
    });
  });

  it('read the filters from the URL and send them to the API', async () => {
    search = 'status=open&severity=warning&rule=disk_high&machine=192.0.2.20';
    const { last } = open('all');
    await screen.findByText('cpu_high');
    expect(last('D7')?.query).toMatchObject({
      status: 'open',
      severity: 'warning',
      rule_key: 'disk_high',
      machine_ip: '192.0.2.20',
    });
  });

  it('do not send a machine filter that is not a valid IPv4 address', async () => {
    search = 'machine=not-an-ip';
    const { last } = open('all');
    await screen.findByText('cpu_high');
    expect(last('D7')?.query['machine_ip']).toBeUndefined();
  });
});

describe('acknowledge', () => {
  it('is offered to an admin for an open alert and sends the machine and alert id', async () => {
    const { last } = open('all');
    fireEvent.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(last('D9')).toBeTruthy());
    expect(last('D9')?.params).toEqual({ ip: '192.0.2.20', alert_id: 7 });
  });

  it('is not offered to a viewer', async () => {
    role = 'viewer';
    open('all');
    await screen.findByText('cpu_high');
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('is not offered for an alert that is already acknowledged', async () => {
    const acknowledged = {
      ...mockAlerts,
      items: [
        {
          ...mockAlerts.items[0],
          status: 'acknowledged',
          acknowledged_at: '2026-12-03T09:40:00.000Z',
        },
      ],
    };
    open('all', { list: () => acknowledged });
    await screen.findByText('cpu_high');
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('shows the request id of a failure and a clear message for a cleared alert', async () => {
    open('all', { ack: () => problem('internal_error', 500) });
    fireEvent.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect((await screen.findByRole('alert')).textContent).toContain('req-3');
    cleanup();
    open('all', { ack: () => problem('alert_already_cleared', 409) });
    fireEvent.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'already cleared',
    );
  });
});

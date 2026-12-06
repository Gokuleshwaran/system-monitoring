// @vitest-environment jsdom
import {
  mockAlertRules,
  mockMachineConfig,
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
import MachineSettingsPage from '../../app/(dashboard)/machines/[ip]/settings/page';
import { ApiClientProvider, ApiProblem } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import { MachineScope } from '../machine-scope/machine-scope';
import { MachineTabs } from '../machine-scope/machine-tabs';

let role: 'admin' | 'viewer' = 'admin';
vi.mock('next/navigation', () => ({
  useParams: () => ({ ip: '192.0.2.10' }),
  usePathname: () => '/machines/192.0.2.10/settings',
}));
vi.mock('../../lib/auth', () => ({
  useCurrentMe: () => ({ user_id: 'u', role, display_name: 'T' }),
}));

beforeEach(() => {
  role = 'admin';
});
afterEach(cleanup);

interface Call {
  id: string;
  params: Record<string, unknown>;
  body: unknown;
}

function open(
  options: { put?: () => unknown; agents?: unknown; withTabs?: boolean } = {},
) {
  const calls: Call[] = [];
  const client = {
    async request(
      contract: { id: string },
      args?: { params?: Record<string, unknown>; body?: unknown },
    ) {
      calls.push({
        id: contract.id,
        params: args?.params ?? {},
        body: args?.body,
      });
      switch (contract.id) {
        case 'D2':
          return mockMachineDetail;
        case 'D12':
          return mockAlertRules;
        case 'S1':
          return mockMachineConfig;
        case 'M4':
          return (
            options.agents ?? {
              items: [
                {
                  machine_ip: '192.0.2.10',
                  agent_version: '1.4.2',
                  status: 'active',
                },
              ],
              next_cursor: null,
            }
          );
        case 'S2': {
          const answer = options.put?.() ?? {
            ...mockMachineConfig,
            effective_version: 3,
          };
          if (answer instanceof Error) throw answer;
          return answer;
        }
        default:
          throw new Error(`unexpected ${contract.id}`);
      }
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      <MachineScope>
        {options.withTabs ? <MachineTabs /> : null}
        <MachineSettingsPage />
      </MachineScope>
    </ApiClientProvider>,
  );
  return {
    calls,
    last: (id: string) => calls.filter((c) => c.id === id).at(-1),
  };
}

describe('machine settings', () => {
  it('shows the agent, its capabilities and the settings with their limits', async () => {
    open();
    const agent = await screen.findByLabelText('Agent');
    await waitFor(() => expect(within(agent).getByText('1.4.2')).toBeTruthy());
    expect(within(agent).getByText('online')).toBeTruthy();
    expect(
      within(screen.getByLabelText('Capabilities')).getByText(
        /no supported GPU/,
      ),
    ).toBeTruthy();
    const heartbeat = await screen.findByLabelText('Heartbeat');
    expect(heartbeat).toBeTruthy();
    expect(screen.getByText('5 to 15')).toBeTruthy(); // the heartbeat floor and ceiling
    expect(
      (screen.getByLabelText('Number of top processes') as HTMLInputElement)
        .value,
    ).toBe('30'); // the override
    expect(
      (screen.getByLabelText('CPU and memory sampling') as HTMLInputElement)
        .value,
    ).toBe('');
  });

  it('shows the alert rules read-only', async () => {
    open();
    const rules = await screen.findByLabelText('Alert rules');
    await within(rules).findByText('cpu_high');
    expect(within(rules).queryByRole('textbox')).toBeNull();
    expect(within(rules).queryByRole('button')).toBeNull();
  });

  it('says when no agent is found for the address', async () => {
    open({ agents: { items: [], next_cursor: null } });
    await screen.findByText('no active agent on this address');
  });

  it('saves an override and says the agent applies it on its next heartbeat', async () => {
    const { last } = open();
    fireEvent.change(await screen.findByLabelText('Heartbeat'), {
      target: { value: '10' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText(
      /Saved as version 3\. The agent applies it on its next heartbeat/,
    );
    expect(last('S2')?.params).toEqual({ ip: '192.0.2.10' });
    const body = last('S2')?.body as {
      intervals_s: Record<string, unknown>;
      top_n: unknown;
    };
    expect(body.intervals_s['heartbeat']).toBe(10);
    expect(body.intervals_s['cpu_mem']).toBeNull(); // an empty box means "use the default"
    expect(body.top_n).toBe(30);
  });

  it('refuses a value outside its limits, names them and sends nothing', async () => {
    const { calls } = open();
    fireEvent.change(await screen.findByLabelText('Heartbeat'), {
      target: { value: '30' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Must be between 5 and 15.');
    expect(
      screen.getByLabelText('Heartbeat').getAttribute('aria-invalid'),
    ).toBe('true');
    expect(calls.some((c) => c.id === 'S2')).toBe(false);
    fireEvent.change(screen.getByLabelText('Heartbeat'), {
      target: { value: 'fast' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText(/Enter a whole number/);
  });

  it('shows the request id of a failed save', async () => {
    open({
      put: () =>
        new ApiProblem({
          code: 'internal_error',
          status: 500,
          message: 'Server error',
          requestId: 'req-6',
          retryable: false,
        } as never),
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Save settings' }),
    );
    expect((await screen.findByText(/Could not save/)).textContent).toContain(
      'req-6',
    );
  });
});

describe('roles', () => {
  it('gives a viewer the administrators-only page and loads no settings', async () => {
    role = 'viewer';
    const { calls } = open();
    await screen.findByRole('heading', { name: 'Administrators only' });
    expect(screen.queryByLabelText('Heartbeat')).toBeNull();
    expect(
      calls.some((c) => c.id === 'S1' || c.id === 'S2' || c.id === 'M4'),
    ).toBe(false);
  });

  it('shows the Settings tab to an admin only', async () => {
    open({ withTabs: true });
    expect(await screen.findByRole('link', { name: 'Settings' })).toBeTruthy();
    cleanup();
    role = 'viewer';
    open({ withTabs: true });
    await screen.findByRole('link', { name: 'Overview' });
    expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
  });
});

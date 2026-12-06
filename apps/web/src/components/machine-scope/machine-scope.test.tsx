// @vitest-environment jsdom
import { mockMachineDetail } from '@smd/api-contracts';
import type { MachineDetail } from '@smd/api-contracts';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientProvider, ApiProblem } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import { MachineScope, useSelectedMachine } from './machine-scope';

let ipParam = '192.0.2.10';
vi.mock('next/navigation', () => ({ useParams: () => ({ ip: ipParam }) }));

beforeEach(() => {
  ipParam = '192.0.2.10';
});
afterEach(cleanup);

function Child() {
  const { ip, machine } = useSelectedMachine();
  return (
    <p>
      page of {ip} / {machine.hostname}
    </p>
  );
}

function open(answer: (ip: string) => unknown) {
  const calls: string[] = [];
  const client = {
    async request(_c: unknown, options?: { params?: { ip?: string } }) {
      const ip = options?.params?.ip ?? '';
      calls.push(ip);
      const result = answer(ip);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as ApiClient;
  const view = render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      <MachineScope>
        <Child />
      </MachineScope>
    </ApiClientProvider>,
  );
  return { calls, view };
}

const detail = (patch: Partial<MachineDetail>): MachineDetail => ({
  ...mockMachineDetail,
  ...patch,
});

describe('MachineScope', () => {
  it('loads the machine of the URL and gives it to the page', async () => {
    const { calls } = open(() => detail({ agent_state: 'active' }));
    await screen.findByText('page of 192.0.2.10 / web-01');
    expect(calls).toEqual(['192.0.2.10']);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['not-an-ip', '192.0.2.999', '%E0%A4%A'])(
    'shows the invalid-address page for %s and makes no request',
    async (segment) => {
      ipParam = segment;
      const { calls } = open(() => detail({}));
      await screen.findByRole('heading', { name: 'Invalid address' });
      expect(calls).toEqual([]);
    },
  );

  it('shows an unsupported-address page for IPv6 and makes no request', async () => {
    ipParam = '2001%3Adb8%3A%3A1';
    const { calls } = open(() => detail({}));
    await screen.findByRole('heading', { name: 'Unsupported address' });
    expect(calls).toEqual([]);
  });

  it('shows a not-found page for an unknown machine', async () => {
    open(
      () =>
        new ApiProblem({
          code: 'machine_not_found',
          status: 404,
          message: 'No such machine',
          retryable: false,
        }),
    );
    await screen.findByRole('heading', { name: 'Machine not found' });
  });

  it('shows the request id of another failure', async () => {
    open(
      () =>
        new ApiProblem({
          code: 'internal_error',
          status: 500,
          message: 'Server error',
          requestId: 'req-9',
          retryable: false,
        }),
    );
    expect((await screen.findByRole('alert')).textContent).toContain('req-9');
  });

  it('warns that a replaced record is history and links the new address', async () => {
    open(() =>
      detail({
        agent_state: 'moved',
        replaced_by_ip: '192.0.2.77' as MachineDetail['replaced_by_ip'],
      }),
    );
    await screen.findByText('Replaced.');
    expect(
      screen.getByRole('link', { name: '192.0.2.77' }).getAttribute('href'),
    ).toBe('/machines/192.0.2.77');
    await screen.findByText('page of 192.0.2.10 / web-01');
  });

  it('warns about a stale record and a revoked agent', async () => {
    open(() => detail({ status: 'stale', agent_state: 'active' }));
    await screen.findByText('Stale.');
    cleanup();
    open(() => detail({ status: 'offline', agent_state: 'revoked' }));
    await screen.findByText('Agent revoked.');
  });
});

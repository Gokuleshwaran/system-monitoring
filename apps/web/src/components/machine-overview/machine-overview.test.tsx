// @vitest-environment jsdom
import {
  mockLatestMetrics,
  mockMachineDetail,
  mockMetricsHistory,
} from '@smd/api-contracts';
import type { LatestMetrics, MachineDetail } from '@smd/api-contracts';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientProvider, ApiProblem } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import { MachineScope } from '../machine-scope/machine-scope';
import { MachineOverview } from './machine-overview';

vi.mock('next/navigation', () => ({
  useParams: () => ({ ip: '192.0.2.10' }),
}));
afterEach(cleanup);

function open(options: {
  machine?: Partial<MachineDetail>;
  metrics?: LatestMetrics | Error;
  history?: unknown;
}) {
  const client = {
    async request(contract: { id: string }) {
      if (contract.id === 'D2') {
        return { ...mockMachineDetail, ...options.machine };
      }
      if (contract.id === 'D4') {
        if (options.history instanceof Error) throw options.history;
        return options.history ?? mockMetricsHistory;
      }
      const metrics = options.metrics ?? mockLatestMetrics;
      if (metrics instanceof Error) throw metrics;
      return metrics;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      <MachineScope>
        <MachineOverview />
      </MachineScope>
    </ApiClientProvider>,
  );
}

const card = (name: string) => within(screen.getByLabelText(name));

describe('MachineOverview', () => {
  it('shows identity, status and every metric group', async () => {
    open({});
    await screen.findByRole('heading', { name: '192.0.2.10 (web-01)' });
    expect(screen.getByText('Online')).toBeTruthy();
    expect(card('System details').getByText('Ubuntu 24.04')).toBeTruthy();
    expect(card('System details').getByText('Virtual machine')).toBeTruthy();
    expect(card('System details').getByText('16.0 GB')).toBeTruthy();
    expect((await screen.findByLabelText('CPU')).textContent).toContain(
      '12.5 %',
    );
    expect(card('Memory').getByText('40.7 %')).toBeTruthy();
    expect(card('Disk').getAllByText('63.0 %').length).toBeGreaterThan(0);
    expect(card('Network').getAllByText('19.5 kB/s').length).toBeGreaterThan(0);
  });

  it('says why the GPU is unavailable and never shows a zero for it', async () => {
    open({});
    await screen.findByLabelText('GPU');
    expect(card('GPU').getByText(/no supported GPU/)).toBeTruthy();
    expect(screen.getByLabelText('GPU').textContent).not.toMatch(/\b0(\.0)?\b/);
  });

  it('gives the permission reason for a GPU the agent cannot read', async () => {
    open({
      machine: {
        capabilities: {
          ...mockMachineDetail.capabilities,
          gpu_status: 'permission_denied',
        },
      },
    });
    await screen.findByLabelText('GPU');
    expect(card('GPU').getByText(/not allowed to read the GPU/)).toBeTruthy();
  });

  it('shows an offline banner and keeps the last values', async () => {
    open({ machine: { status: 'offline' } });
    await screen.findByText('Offline.');
    expect((await screen.findByLabelText('CPU')).textContent).toContain(
      '12.5 %',
    );
  });

  it('shows an empty state when no group has data', async () => {
    const none = {
      ...mockLatestMetrics,
      cpu: {
        ...mockLatestMetrics.cpu,
        available: false,
        sampled_at: null,
        cpu_pct: null,
        cpu_user_pct: null,
        cpu_system_pct: null,
        load_avg_1: null,
      },
      memory: {
        ...mockLatestMetrics.memory,
        available: false,
        sampled_at: null,
        used_bytes: null,
        total_bytes: null,
        used_pct: null,
        swap_used_bytes: null,
      },
      disk: {
        ...mockLatestMetrics.disk,
        available: false,
        sampled_at: null,
        read_bps: null,
        write_bps: null,
        used_pct_max: null,
        volumes: [],
      },
      network: {
        ...mockLatestMetrics.network,
        available: false,
        sampled_at: null,
        rx_bps: null,
        tx_bps: null,
        interfaces: [],
      },
    } as LatestMetrics;
    open({ metrics: none });
    await screen.findByText(
      'No metrics have been received from this machine yet.',
    );
    expect(screen.queryByLabelText('CPU')).toBeNull();
  });

  it('lists earlier addresses of the same agent, linked, without merging data', async () => {
    open({
      machine: {
        ip_history: [
          {
            assigned_at: '2026-12-02T10:00:00.000Z' as never,
            ended_at: null,
            reason: 'ip_change',
            previous_ip: '192.0.2.7' as never,
          },
        ],
      },
    });
    await screen.findByText('Earlier addresses of this host');
    expect(
      screen.getByRole('link', { name: '192.0.2.7' }).getAttribute('href'),
    ).toBe('/machines/192.0.2.7');
  });

  it('shows the request id when the metrics fail, with the machine still visible', async () => {
    open({
      metrics: new ApiProblem({
        code: 'internal_error',
        status: 500,
        message: 'Server error',
        requestId: 'req-55',
        retryable: false,
      }),
    });
    expect((await screen.findByRole('alert')).textContent).toContain('req-55');
    expect(card('System details').getByText('Ubuntu 24.04')).toBeTruthy();
  });

  it('shows the CPU and memory level as text and a text alternative for the trend', async () => {
    open({});
    const cpu = await screen.findByLabelText('CPU');
    expect(within(cpu).getByRole('meter').getAttribute('aria-valuetext')).toBe(
      '12.5 %, normal',
    );
    expect(within(cpu).getByText('Normal')).toBeTruthy();
    await within(cpu).findByText(
      'CPU usage, last 15 minutes: latest 12.0 %, lowest 10.0 %, highest 12.0 %.',
    );
    const memory = screen.getByLabelText('Memory');
    expect(within(memory).getByText('Available')).toBeTruthy();
    expect(within(memory).getByText('9.5 GB')).toBeTruthy();
    await within(memory).findByText(
      /Memory used, last 15 minutes: latest 41.0 %/,
    );
  });

  it('marks a CPU at the warning and critical thresholds', async () => {
    const hot = (pct: number): LatestMetrics => ({
      ...mockLatestMetrics,
      cpu: { ...mockLatestMetrics.cpu, cpu_pct: pct },
    });
    open({ metrics: hot(90) });
    const cpu = await screen.findByLabelText('CPU');
    expect(within(cpu).getByText('Warning')).toBeTruthy();
    cleanup();
    open({ metrics: hot(97) });
    expect(
      await within(await screen.findByLabelText('CPU')).findByText('Critical'),
    ).toBeTruthy();
  });

  it('keeps the live numbers when the trend cannot be loaded', async () => {
    open({
      history: new ApiProblem({
        code: 'internal_error',
        status: 500,
        message: 'Server error',
        retryable: false,
      }),
    });
    const cpu = await screen.findByLabelText('CPU');
    expect(within(cpu).getByText('12.5 %', { selector: 'dd' })).toBeTruthy();
    expect(
      within(cpu).getByText(/no data in the last 15 minutes/),
    ).toBeTruthy();
  });
});

// @vitest-environment jsdom
import { mockLatestMetrics, mockMachineDetail } from '@smd/api-contracts';
import type { LatestMetrics, MachineDetail } from '@smd/api-contracts';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { GpuContent, gpuReason } from './gpu-panel';

afterEach(cleanup);

const NOW = Date.parse('2026-12-03T10:15:10.000Z');
const SAMPLED = '2026-12-03T10:15:05.000Z';

const caps = (
  patch: Partial<MachineDetail['capabilities']>,
): MachineDetail => ({
  ...mockMachineDetail,
  capabilities: { ...mockMachineDetail.capabilities, ...patch },
});

function metrics(
  gpu: Partial<LatestMetrics['gpu']>,
  gpus: LatestMetrics['gpus'] = [],
): LatestMetrics {
  return {
    ...mockLatestMetrics,
    gpu: { ...mockLatestMetrics.gpu, ...gpu },
    gpus,
  } as LatestMetrics;
}

const SUPPORTED = caps({
  gpu_status: 'supported',
  gpu_vendor: 'NVIDIA',
  gpu_count: 2,
  gpu_driver_version: '555.1',
});

const live = (extra: Partial<LatestMetrics['gpu']> = {}) =>
  metrics(
    {
      available: true,
      sampled_at: SAMPLED as never,
      util_pct: 50,
      mem_used_bytes: 1073741824,
      temp_c: 61,
      power_w: 120,
      ...extra,
    },
    [
      { device: '0', util_pct: 50, mem_used_bytes: 1073741824, temp_c: 61 },
      { device: '1', util_pct: 93, mem_used_bytes: null, temp_c: null },
    ],
  );

describe('GpuContent', () => {
  it('shows one card per GPU with usage, memory and temperature', () => {
    render(<GpuContent machine={SUPPORTED} m={live()} now={NOW} />);
    const first = within(screen.getByLabelText('GPU 0'));
    expect(first.getByText('1.0 GB')).toBeTruthy();
    expect(first.getByText('61.0 °C')).toBeTruthy();
    const second = within(screen.getByLabelText('GPU 1'));
    expect(second.getByText('Warning')).toBeTruthy(); // 93 % is over the 90 % level
    expect(second.getAllByText('n/a')).toHaveLength(2); // missing values are not 0
    expect(screen.getByText('NVIDIA, driver 555.1')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('labels old values instead of showing them as current', () => {
    const old = live({ sampled_at: '2026-12-03T10:14:00.000Z' as never });
    render(<GpuContent machine={SUPPORTED} m={old} now={NOW} />);
    expect(screen.getByRole('status').textContent).toContain('not current');
  });

  it('labels values of an offline machine as old too', () => {
    render(
      <GpuContent
        machine={{ ...SUPPORTED, status: 'offline' }}
        m={live()}
        now={NOW}
      />,
    );
    expect(screen.getByRole('status').textContent).toContain('not current');
  });

  it.each([
    [
      { gpu_status: 'permission_denied' as const },
      /not allowed to read the GPU/,
    ],
    [{ gpu_status: 'supported' as const }, /not reporting GPU data right now/],
    [{ gpu_status: 'unsupported' as const, gpu_count: 0 }, /no GPU detected/],
    [
      { gpu_status: 'unsupported' as const, gpu_vendor: 'AMD', gpu_count: 1 },
      /AMD GPU was found, but only NVIDIA/,
    ],
    [{ gpu_status: 'unsupported' as const }, /no supported GPU/],
  ])('explains an unavailable GPU (%j)', (patch, text) => {
    const machine = caps(patch);
    render(<GpuContent machine={machine} m={metrics({})} now={NOW} />);
    expect(screen.getByText(text)).toBeTruthy();
    expect(gpuReason(machine)).toMatch(text);
    expect(screen.queryByRole('meter')).toBeNull();
  });
});

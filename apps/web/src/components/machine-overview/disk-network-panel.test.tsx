// @vitest-environment jsdom
import { mockLatestMetrics } from '@smd/api-contracts';
import type { LatestMetrics } from '@smd/api-contracts';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskContent, NetworkContent, volumePct } from './disk-network-panel';

afterEach(cleanup);

const GB = 1024 ** 3;
const disk = (
  volumes: LatestMetrics['disk']['volumes'],
): LatestMetrics['disk'] => ({
  ...mockLatestMetrics.disk,
  volumes,
});
const vol = (device: string, used: number | null, total: number | null) => ({
  device,
  used_bytes: used,
  total_bytes: total,
  read_bps: null,
  write_bps: 1024,
});

describe('volumePct', () => {
  it('is the used share', () => {
    expect(volumePct(vol('/', 5 * GB, 10 * GB))).toBe(50);
  });
  it('is null, not 0, when a size is unknown or the volume has no size', () => {
    expect(volumePct(vol('/', null, 10 * GB))).toBeNull();
    expect(volumePct(vol('/', 5 * GB, null))).toBeNull();
    expect(volumePct(vol('/', 0, 0))).toBeNull();
  });
});

describe('DiskContent', () => {
  it('shows each volume with used, total and share, and its level as text', () => {
    render(
      <DiskContent
        disk={disk([
          vol('C:', 5 * GB, 10 * GB),
          vol('D:', 9 * GB, 10 * GB),
          vol('E:', 9.7 * GB, 10 * GB),
        ])}
      />,
    );
    const c = within(screen.getByLabelText('Volume C:'));
    expect(c.getByText('5.0 GB')).toBeTruthy();
    expect(c.getByText('10.0 GB')).toBeTruthy();
    expect(c.getByText('50.0 %', { selector: 'dd' })).toBeTruthy();
    expect(c.getByText('Normal')).toBeTruthy();
    expect(
      within(screen.getByLabelText('Volume D:')).getByText('Warning'),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText('Volume E:')).getByText('Critical'),
    ).toBeTruthy();
  });

  it('shows an unmeasured value as n/a and has no meter without a share', () => {
    render(<DiskContent disk={disk([vol('X:', null, null)])} />);
    const x = within(screen.getByLabelText('Volume X:'));
    expect(x.queryByRole('meter')).toBeNull();
    expect(x.getAllByText('n/a').length).toBeGreaterThanOrEqual(4);
    expect(x.queryByText('0.0 %')).toBeNull();
  });

  it('says so when the machine reports no disk data', () => {
    render(
      <DiskContent
        disk={{
          ...mockLatestMetrics.disk,
          available: false,
          sampled_at: null,
          read_bps: null,
          write_bps: null,
          used_pct_max: null,
          volumes: [],
        }}
      />,
    );
    expect(screen.getByText(/no disk data received/)).toBeTruthy();
  });
});

describe('NetworkContent', () => {
  it('shows the total and each interface in a table', () => {
    render(
      <NetworkContent
        network={{
          ...mockLatestMetrics.network,
          interfaces: [
            { device: 'eth0', rx_bps: 2048, tx_bps: null },
            { device: 'lo', rx_bps: 0, tx_bps: 0 },
          ],
        }}
      />,
    );
    const row = within(screen.getByRole('row', { name: /eth0/ }));
    expect(row.getByText('2.0 kB/s')).toBeTruthy();
    expect(row.getByText('n/a')).toBeTruthy(); // not measured, not 0
    expect(
      within(screen.getByRole('row', { name: /lo/ })).getAllByText('0 B/s'),
    ).toHaveLength(2);
  });

  it('says so when the machine reports no network data', () => {
    render(
      <NetworkContent
        network={{
          ...mockLatestMetrics.network,
          available: false,
          sampled_at: null,
          rx_bps: null,
          tx_bps: null,
          interfaces: [],
        }}
      />,
    );
    expect(screen.getByText(/no network data received/)).toBeTruthy();
  });
});

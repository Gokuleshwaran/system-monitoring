// @vitest-environment jsdom
import { DEFAULT_AGENT_CONFIG, mockDefaultConfig } from '@smd/api-contracts';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultsPage } from './defaults-page';
import { problem, renderOver } from './harness';

afterEach(cleanup);

const open = (
  put: () => unknown = () => ({ ...mockDefaultConfig, config_version: 5 }),
) =>
  renderOver(<DefaultsPage />, (id) =>
    id === 'S3' ? mockDefaultConfig : put(),
  );

describe('default settings', () => {
  it('shows the current defaults with their limits', async () => {
    open();
    const heartbeat = (await screen.findByLabelText(
      'Heartbeat',
    )) as HTMLInputElement;
    expect(heartbeat.value).toBe(
      String(DEFAULT_AGENT_CONFIG.intervals_s.heartbeat),
    );
    expect(screen.getByText('5 to 15')).toBeTruthy();
  });

  it('saves the whole configuration and says agents apply it on their next heartbeat', async () => {
    const { last } = open();
    fireEvent.change(await screen.findByLabelText('Heartbeat'), {
      target: { value: '10' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await screen.findByText(
      /Saved as version 5\. Agents apply it on their next heartbeat/,
    );
    const body = last('S4')?.body as {
      intervals_s: { heartbeat: number; cpu_mem: number };
      top_n: number;
    };
    expect(body.intervals_s.heartbeat).toBe(10);
    expect(body.intervals_s.cpu_mem).toBe(
      DEFAULT_AGENT_CONFIG.intervals_s.cpu_mem,
    ); // every value is sent
  });

  it('refuses a value out of range or a missing value and sends nothing', async () => {
    const { calls } = open();
    fireEvent.change(await screen.findByLabelText('Heartbeat'), {
      target: { value: '99' },
    });
    fireEvent.change(screen.getByLabelText('Number of top processes'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await screen.findByText('Must be between 5 and 15.');
    expect(screen.getByText('Enter a whole number.')).toBeTruthy();
    expect(calls.some((c) => c.id === 'S4')).toBe(false);
  });

  it('shows the request id of a failed save', async () => {
    open(() => problem('internal_error', 500));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Save defaults' }),
    );
    expect((await screen.findByText(/Could not save/)).textContent).toContain(
      'req-9',
    );
  });
});

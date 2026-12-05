// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LastUpdatedIndicator,
  LastUpdatedProvider,
  formatAgo,
  useReportLastUpdated,
} from './last-updated';

afterEach(cleanup);

function Reporter({ at }: { at: number | null }) {
  useReportLastUpdated(at);
  return null;
}

describe('formatAgo', () => {
  it.each([
    [0, '0 s ago'],
    [3_000, '3 s ago'],
    [59_000, '59 s ago'],
    [60_000, '1 min ago'],
    [3_599_000, '59 min ago'],
    [3_600_000, '1 h ago'],
    [47 * 3_600_000, '47 h ago'],
    [48 * 3_600_000, '2 d ago'],
  ])('%i ms is %s', (ms, text) => {
    expect(formatAgo(1_000_000_000, 1_000_000_000 - ms)).toBe(text);
  });

  it('never goes negative when the data is dated slightly in the future', () => {
    expect(formatAgo(1_000, 5_000)).toBe('0 s ago');
  });
});

describe('LastUpdatedIndicator', () => {
  it('says there is no data until a page reports', () => {
    render(
      <LastUpdatedProvider>
        <LastUpdatedIndicator />
      </LastUpdatedProvider>,
    );
    expect(screen.getByLabelText('Last updated').textContent).toBe(
      'Updated: no data yet',
    );
  });

  it('shows the newest of several reports, and falls back when a reporter goes away', () => {
    const now = Date.now();
    const view = render(
      <LastUpdatedProvider>
        <Reporter at={now - 60_000} />
        <Reporter at={now - 5_000} />
        <LastUpdatedIndicator />
      </LastUpdatedProvider>,
    );
    const time = () =>
      screen.getByLabelText('Last updated').querySelector('time');
    expect(time()?.textContent).toMatch(/^[3-7] s ago$/);
    expect(time()?.getAttribute('datetime')).toBe(
      new Date(now - 5_000).toISOString(),
    );

    view.rerender(
      <LastUpdatedProvider>
        <Reporter at={now - 60_000} />
        <LastUpdatedIndicator />
      </LastUpdatedProvider>,
    );
    expect(time()?.textContent).toBe('1 min ago');
  });

  it('keeps counting while nothing new arrives', async () => {
    const at = Date.now() - 2_000;
    render(
      <LastUpdatedProvider>
        <Reporter at={at} />
        <LastUpdatedIndicator />
      </LastUpdatedProvider>,
    );
    const before = screen.getByLabelText('Last updated').textContent;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_200));
    });
    expect(screen.getByLabelText('Last updated').textContent).not.toBe(before);
  }, 10_000);
});

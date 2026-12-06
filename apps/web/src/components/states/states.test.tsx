// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EmptyState,
  ErrorPanel,
  OfflineBanner,
  ScrollRegion,
  Skeleton,
} from '.';

afterEach(cleanup);

describe('Skeleton', () => {
  it('announces what loads once and hides the bars', () => {
    const { container } = render(
      <Skeleton label="Loading machines" lines={4} />,
    );
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-busy')).toBe('true');
    expect(status.textContent).toBe('Loading machines…');
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
  });
});

describe('EmptyState', () => {
  it('gives the reason in text', () => {
    render(<EmptyState title="No alerts">Nothing has fired.</EmptyState>);
    expect(screen.getByRole('status').textContent).toContain('No alerts');
    expect(screen.getByText('Nothing has fired.')).toBeTruthy();
  });
});

describe('ErrorPanel', () => {
  it('shows the message and request id and retries', () => {
    const retry = vi.fn();
    render(
      <ErrorPanel
        title="Could not load the list"
        error={{ message: 'Server error', requestId: 'req-9' }}
        onRetry={retry}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Could not load the list');
    expect(alert.textContent).toContain('Server error');
    expect(alert.textContent).toContain('req-9');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('omits the request id and the button when there are none', () => {
    render(
      <ErrorPanel
        title="Failed"
        error={{ message: 'x', requestId: undefined }}
      />,
    );
    expect(screen.queryByText(/Request id/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('OfflineBanner', () => {
  it('appears while the browser is offline and goes when it returns', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get');
    online.mockReturnValue(true);
    render(<OfflineBanner />);
    expect(screen.queryByText(/You are offline/)).toBeNull();
    online.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(screen.getByText(/You are offline/)).toBeTruthy();
    online.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(screen.queryByText(/You are offline/)).toBeNull();
    online.mockRestore();
  });
});

describe('ScrollRegion', () => {
  it('is a named region that a keyboard can reach', () => {
    render(
      <ScrollRegion label="Machines">
        <table />
      </ScrollRegion>,
    );
    const region = screen.getByRole('region', { name: 'Machines table' });
    expect(region.getAttribute('tabindex')).toBe('0');
  });
});

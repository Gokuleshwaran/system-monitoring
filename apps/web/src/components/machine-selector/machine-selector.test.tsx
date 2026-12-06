// @vitest-environment jsdom
import { mockMachineList } from '@smd/api-contracts';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientProvider } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import { MachineSelector } from './machine-selector';

let pathname = '/machines/192.0.2.10/history';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

beforeEach(() => {
  pathname = '/machines/192.0.2.10/history';
});
afterEach(cleanup);

function open() {
  const queries: Record<string, unknown>[] = [];
  const client = {
    async request(_c: unknown, options?: { query?: Record<string, unknown> }) {
      queries.push(options?.query ?? {});
      return mockMachineList;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      <MachineSelector />
    </ApiClientProvider>,
  );
  return { queries };
}

describe('MachineSelector', () => {
  it('requests nothing until it is opened', () => {
    const { queries } = open();
    expect(queries).toEqual([]);
  });

  it('lists machines and keeps the current sub-page when switching', async () => {
    const { queries } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Switch machine' }));
    const link = await screen.findByRole('link', { name: /192\.0\.2\.20/ });
    expect(link.getAttribute('href')).toBe('/machines/192.0.2.20/history');
    expect(
      screen.getByRole('link', { name: /192\.0\.2\.10 \(web-01\)/ }),
    ).toBeTruthy();
    expect(queries[0]).toMatchObject({ limit: 10 });
  });

  it('searches by IP or hostname', async () => {
    const { queries } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Switch machine' }));
    await screen.findByRole('list', { name: 'Machines' });
    fireEvent.change(screen.getByLabelText('Search by IP or hostname'), {
      target: { value: ' web ' },
    });
    await waitFor(() => expect(queries.at(-1)).toMatchObject({ q: 'web' }));
  });

  it('links to the overview when no machine page is open', async () => {
    pathname = '/';
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Switch machine' }));
    const link = await screen.findByRole('link', { name: /192\.0\.2\.20/ });
    expect(link.getAttribute('href')).toBe('/machines/192.0.2.20');
  });
});

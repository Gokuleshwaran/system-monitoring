// @vitest-environment jsdom
import { machineDetailContract, mockMachineDetail } from '@smd/api-contracts';
import { cleanup, render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiClient } from './client';
import { ApiProblem } from './problem';
import { ApiClientProvider, useApiClient } from './provider';
import { useApi } from './use-api';

afterEach(() => {
  cleanup();
  setVisibility('visible');
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

function fakeClient(answer: (ip: string) => unknown = () => mockMachineDetail) {
  const calls: string[] = [];
  const client = {
    async request(_contract: unknown, options?: { params?: { ip?: string } }) {
      const ip = options?.params?.ip ?? '';
      calls.push(ip);
      const result = answer(ip);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as ApiClient;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      {children}
    </ApiClientProvider>
  );
  return { calls, wrapper };
}

describe('useApi', () => {
  it('reads the endpoint once and returns the parsed data', async () => {
    const { calls, wrapper } = fakeClient();
    const { result } = renderHook(
      () => useApi(machineDetailContract, { params: { ip: '192.0.2.10' } }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data?.ip).toBe(mockMachineDetail.ip);
    await sleep(100);
    expect(calls).toEqual(['192.0.2.10']);
  });

  it('makes no request while its arguments are null', async () => {
    const { calls, wrapper } = fakeClient();
    renderHook(() => useApi(machineDetailContract, null), { wrapper });
    await sleep(80);
    expect(calls).toEqual([]);
  });

  it('polls at its interval and stops while the tab is hidden, then resumes', async () => {
    const { calls, wrapper } = fakeClient();
    renderHook(
      () =>
        useApi(
          machineDetailContract,
          { params: { ip: '192.0.2.10' } },
          { pollMs: 40 },
        ),
      { wrapper },
    );
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(3));

    setVisibility('hidden');
    await sleep(60); // let a request that was already due finish
    const whileHidden = calls.length;
    await sleep(250);
    expect(calls.length).toBe(whileHidden);

    setVisibility('visible');
    await waitFor(() => expect(calls.length).toBeGreaterThan(whileHidden));
  });

  it('keys the cache by the machine IP: a new IP never shows the old machine data', async () => {
    const { calls, wrapper } = fakeClient((ip) => ({
      ...mockMachineDetail,
      hostname: `host-of-${ip}`,
    }));
    let ip = '192.0.2.10';
    const { result, rerender } = renderHook(
      () => useApi(machineDetailContract, { params: { ip } }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.data?.hostname).toBe('host-of-192.0.2.10'),
    );
    ip = '192.0.2.11';
    rerender();
    // Until the new machine has answered there is no data, not the previous machine's.
    expect(result.current.data).toBeUndefined();
    await waitFor(() =>
      expect(result.current.data?.hostname).toBe('host-of-192.0.2.11'),
    );
    expect(calls).toEqual(['192.0.2.10', '192.0.2.11']);
  });

  it('does not retry a failure the API marked as not retryable', async () => {
    const { calls, wrapper } = fakeClient(
      () =>
        new ApiProblem({
          code: 'machine_not_found',
          status: 404,
          message: 'No such machine',
          requestId: 'req-1',
          retryable: false,
        }),
    );
    const { result } = renderHook(
      () => useApi(machineDetailContract, { params: { ip: '192.0.2.10' } }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.error?.requestId).toBe('req-1');
    await sleep(150);
    expect(calls.length).toBe(1);
  });
});

describe('useApiClient', () => {
  it('fails clearly without a provider', () => {
    function Probe() {
      useApiClient();
      return null;
    }
    const silence = console.error;
    console.error = () => undefined;
    try {
      expect(() => render(<Probe />)).toThrow(/ApiClientProvider/);
    } finally {
      console.error = silence;
    }
  });
});

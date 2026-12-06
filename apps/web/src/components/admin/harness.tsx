// Test helper for the admin pages (E8-17): renders a page over a fake API client that records every call.
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApiClientProvider, ApiProblem } from '../../lib/api';
import type { ApiClient } from '../../lib/api';

export interface Call {
  id: string;
  params: Record<string, unknown>;
  query: Record<string, unknown>;
  body: unknown;
}

export function problem(code: string, status: number, message = 'nope') {
  return new ApiProblem({
    code,
    status,
    message,
    requestId: 'req-9',
    retryable: false,
  } as never);
}

export function renderOver(
  ui: ReactNode,
  answer: (id: string, call: Call) => unknown,
) {
  const calls: Call[] = [];
  const client = {
    async request(
      contract: { id: string },
      args?: {
        params?: Record<string, unknown>;
        query?: Record<string, unknown>;
        body?: unknown;
      },
    ) {
      const call = {
        id: contract.id,
        params: args?.params ?? {},
        query: args?.query ?? {},
        body: args?.body,
      };
      calls.push(call);
      const result = answer(contract.id, call);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as ApiClient;
  render(
    <ApiClientProvider baseUrl="https://api.example.com" client={client}>
      {ui}
    </ApiClientProvider>,
  );
  return {
    calls,
    last: (id: string) => calls.filter((c) => c.id === id).at(-1),
  };
}

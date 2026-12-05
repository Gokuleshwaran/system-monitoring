'use client';

// Reads one endpoint and keeps it fresh (E8-3). The cache key holds the contract and every path and query value, so
// the selected machine IP is part of the key: switching machines can never show the previous machine's data. Polling
// stops while the tab is hidden or the browser is offline (approved decision I). A failure that the API marks as not
// retryable is not retried.
import useSWR from 'swr';
import type { SWRResponse } from 'swr';
import type { EndpointContract } from '@smd/api-contracts';
import type { ResponseOf } from './client';
import type { PathParams, QueryParams } from './path';
import { isApiProblem } from './problem';
import type { ApiProblem } from './problem';
import { useApiClient } from './provider';

/** The refresh interval of live (latest) data. */
export const LATEST_POLL_MS = 5000;

export interface UseApiArgs {
  readonly params?: PathParams;
  readonly query?: QueryParams;
}

export interface UseApiOptions {
  /** Refresh interval in milliseconds; 0 or absent reads once (and again on focus or reconnect). */
  readonly pollMs?: number;
}

/** `args` of `null` waits (for example until a machine is selected). */
export function useApi<C extends EndpointContract>(
  contract: C,
  args: UseApiArgs | null,
  options: UseApiOptions = {},
): SWRResponse<ResponseOf<C>, ApiProblem> {
  const client = useApiClient();
  const pollMs = options.pollMs ?? 0;
  const key =
    args === null
      ? null
      : ([
          'api',
          contract.id,
          args.params ?? null,
          args.query ?? null,
        ] as const);

  return useSWR<ResponseOf<C>, ApiProblem>(
    key,
    () =>
      client.request(contract, {
        ...(args?.params ? { params: args.params } : {}),
        ...(args?.query ? { query: args.query } : {}),
      }),
    {
      refreshInterval: pollMs,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
      // Interval refreshes are de-duplicated; keep the window below the interval so they are not swallowed.
      dedupingInterval:
        pollMs > 0 ? Math.min(2000, Math.floor(pollMs / 2)) : 2000,
      shouldRetryOnError: (error: unknown) =>
        isApiProblem(error) ? error.retryable : true,
      errorRetryCount: 3,
      errorRetryInterval: 5000,
    },
  );
}

'use client';

// Gives the screens one API client and one data cache (E8-3). The token source and the sign-out hook are passed as
// functions and read through refs, so changing them never rebuilds the client or throws the cache away. E8-4 puts the
// Supabase session behind `getToken`.
import { createContext, useContext, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { SWRConfig } from 'swr';
import { createApiClient } from './client';
import type { ApiClient } from './client';

const ApiClientContext = createContext<ApiClient | null>(null);

export interface ApiClientProviderProps {
  readonly baseUrl: string;
  readonly getToken?: () => Promise<string | null> | string | null;
  readonly onUnauthorized?: () => void;
  /** Replaces the client entirely (tests). */
  readonly client?: ApiClient;
  /** The fetch implementation (tests). */
  readonly fetch?: typeof fetch;
  readonly children: ReactNode;
}

export function ApiClientProvider(props: ApiClientProviderProps) {
  const getToken = useRef(props.getToken);
  const onUnauthorized = useRef(props.onUnauthorized);
  getToken.current = props.getToken;
  onUnauthorized.current = props.onUnauthorized;

  const { baseUrl, client: given, fetch: fetchImpl } = props;
  const client = useMemo(
    () =>
      given ??
      createApiClient({
        baseUrl,
        getToken: () => getToken.current?.() ?? null,
        onUnauthorized: () => onUnauthorized.current?.(),
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      }),
    [baseUrl, given, fetchImpl],
  );

  // A fresh cache per provider: nothing leaks between sessions or tests.
  return (
    <ApiClientContext.Provider value={client}>
      <SWRConfig value={{ provider: () => new Map() }}>
        {props.children}
      </SWRConfig>
    </ApiClientContext.Provider>
  );
}

export function useApiClient(): ApiClient {
  const client = useContext(ApiClientContext);
  if (client === null) {
    throw new Error('useApiClient needs an ApiClientProvider above it');
  }
  return client;
}

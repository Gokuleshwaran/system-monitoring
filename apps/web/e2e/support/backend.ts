// A fake Supabase and a fake API, answered inside the browser (Playwright `page.route`). The dashboard under test is
// the real build with its real Content-Security-Policy; only the two network peers are replaced. Responses come from
// the `@smd/api-contracts` mocks, so they always match the contracts. Nothing here reaches the internet.
import {
  createProblem,
  mockAlertRules,
  mockAlerts,
  mockDefaultConfig,
  mockInventory,
  mockLatestMetrics,
  mockMachineConfig,
  mockMachineDetail,
  mockMachineList,
  mockMe,
  mockMetricsHistory,
  mockRecommendations,
  mockTopProcesses,
} from '@smd/api-contracts';
import { expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

export const SUPABASE_URL = 'https://supabase.example.test';
export const SUPABASE_ANON_KEY = 'e2e-anon-key-not-a-real-secret-0000';
export const API_URL = 'https://api.example.test';

export type Role = 'viewer' | 'admin';

const b64 = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

/** A structurally valid but unsigned token: the fake API accepts any bearer token. */
function fakeAccessToken(): string {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: mockMe.user_id, role: 'authenticated', aud: 'authenticated', exp })}.x`;
}

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
};

function json(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({
    status,
    headers: { ...cors, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function problem(
  route: Route,
  code: 'internal_error' | 'forbidden' | 'route_not_found',
): Promise<void> {
  const body = createProblem({
    code,
    requestId: 'e2e-request',
    instance: new URL(route.request().url()).pathname,
  });
  return route.fulfill({
    status: body.status,
    headers: {
      ...cors,
      'content-type': 'application/problem+json',
      'x-request-id': 'e2e-request',
    },
    body: JSON.stringify(body),
  });
}

const page1 = { items: [], next_cursor: null };

export interface BackendOptions {
  readonly role?: Role;
  /** Paths (after /api/v1) that answer with a server error, to see the error states. */
  readonly failing?: readonly string[];
  /** Every API path requested, in order (read it to check what a page asked for). */
  readonly seen?: string[];
}

/** Answers Supabase sign-in and the API for one page. Call before the first navigation. */
export async function installBackend(
  page: Page,
  options: BackendOptions = {},
): Promise<void> {
  const role = options.role ?? 'viewer';

  await page.route(`${SUPABASE_URL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: cors });
    }
    if (url.pathname.endsWith('/auth/v1/token')) {
      const token = fakeAccessToken();
      return json(route, {
        access_token: token,
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'e2e-refresh',
        user: {
          id: mockMe.user_id,
          aud: 'authenticated',
          role: 'authenticated',
          email: 'viewer@example.test',
          app_metadata: {},
          user_metadata: {},
          created_at: '2026-01-01T00:00:00Z',
        },
      });
    }
    if (url.pathname.endsWith('/auth/v1/logout')) {
      return route.fulfill({ status: 204, headers: cors });
    }
    return json(route, {});
  });

  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: cors });
    }
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1/, '');
    options.seen?.push(`${request.method()} ${path}`);
    if (options.failing?.includes(path))
      return problem(route, 'internal_error');

    if (path === '/me') return json(route, { ...mockMe, role });
    if (path === '/machines') return json(route, mockMachineList);
    if (path === '/alerts') return json(route, mockAlerts);
    if (path === '/recommendations') return json(route, mockRecommendations);
    if (path === '/alert-rules') return json(route, mockAlertRules);

    const machine = /^\/machines\/([^/]+)(\/.*)?$/.exec(path);
    if (machine) {
      const ip = decodeURIComponent(machine[1] ?? '');
      switch (machine[2] ?? '') {
        case '':
          return json(route, { ...mockMachineDetail, ip });
        case '/metrics/latest':
          return json(route, { ...mockLatestMetrics, machine_ip: ip });
        case '/metrics/history':
          return json(route, mockMetricsHistory);
        case '/processes/top':
          return json(route, mockTopProcesses);
        case '/processes/inventory':
          return json(route, mockInventory);
        case '/alerts':
          return json(route, mockAlerts);
        case '/recommendations':
          return json(route, mockRecommendations);
        case '/config':
          return json(route, { ...mockMachineConfig, machine_ip: ip });
      }
    }

    if (role === 'admin') {
      if (path === '/admin/config/defaults')
        return json(route, mockDefaultConfig);
      if (
        path === '/admin/enrollment-tokens' ||
        path === '/admin/agents' ||
        path === '/admin/audit-events'
      ) {
        return json(route, page1);
      }
    }
    return problem(
      route,
      role === 'viewer' && path.startsWith('/admin')
        ? 'forbidden'
        : 'route_not_found',
    );
  });
}

/** Signs in through the real login form (the fake Supabase accepts any password). */
export async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  // Typing before React has hydrated the form loses the text, so fill until the values stay.
  await expect(async () => {
    await page.getByLabel('Email').fill('viewer@example.test');
    await page.getByLabel('Password').fill('correct horse battery staple');
    await expect(page.getByLabel('Email')).toHaveValue('viewer@example.test');
  }).toPass({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('/', { timeout: 30_000 });
}

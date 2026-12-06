// Adds the Content-Security-Policy with a fresh nonce to every page request (E10-8). The public settings are read
// from the server's environment here, at request time, so one built image serves every environment.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  buildCsp,
  cspHeaderName,
  newNonce,
  parseCspMode,
} from './security/csp';

export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const policy = buildCsp({
    nonce,
    apiUrl: process.env['NEXT_PUBLIC_API_BASE_URL'] ?? 'http://localhost:4000',
    supabaseUrl: process.env['NEXT_PUBLIC_SUPABASE_URL'],
    development: process.env['NODE_ENV'] === 'development',
  });
  const header = cspHeaderName(parseCspMode(process.env['CSP_MODE']));

  // The framework reads the nonce from the request's policy header; the browser reads the response header.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set(header, policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(header, policy);
  return response;
}

export const config = {
  matcher: [
    {
      // Not the static files or the image optimizer, and not prefetches.
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};

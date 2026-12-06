import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const repoRoot = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// Headers that need no per-request value. The Content-Security-Policy has a nonce, so it is set in `src/proxy.ts`;
// HSTS belongs to the TLS proxy in front of the site.
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  },
];

// Workspace packages are consumed as built ESM (`pnpm -r build` builds them first), so they are not transpiled here.
const nextConfig: NextConfig = {
  // A self-contained server for the container image (E10-8). The tracing root is the repository root so that the
  // workspace packages are included.
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  poweredByHeader: false,
  headers() {
    return Promise.resolve([{ source: '/:path*', headers: securityHeaders }]);
  },
};

export default nextConfig;

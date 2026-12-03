import type { NextConfig } from 'next';

// Workspace packages are consumed as built ESM (`pnpm -r build` builds them first), so they are not transpiled here.
const nextConfig: NextConfig = {};

export default nextConfig;

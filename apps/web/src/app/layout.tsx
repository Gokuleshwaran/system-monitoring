import type { ReactNode } from 'react';
import { loadEnv } from '../config/env';

// Fail fast: an invalid public environment fails `next build` (exit code 1, safe message).
loadEnv();

export const metadata = { title: 'System Monitoring Dashboard' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

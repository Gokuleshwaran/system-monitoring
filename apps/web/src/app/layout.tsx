import type { ReactNode } from 'react';
import { loadEnv } from '../config/env';
import { ApiClientProvider } from '../lib/api';
import '../styles/tokens.css';
import '../styles/globals.css';

// Fail fast: an invalid public environment fails `next build` (exit code 1, safe message).
const env = loadEnv();

export const metadata = { title: 'System Monitoring Dashboard' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        <ApiClientProvider baseUrl={env.NEXT_PUBLIC_API_BASE_URL}>
          {children}
        </ApiClientProvider>
      </body>
    </html>
  );
}

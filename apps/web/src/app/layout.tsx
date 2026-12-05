import type { ReactNode } from 'react';
import { loadEnv } from '../config/env';
import '../styles/tokens.css';
import '../styles/globals.css';

// Fail fast: an invalid public environment fails `next build` (exit code 1, safe message).
loadEnv();

export const metadata = { title: 'System Monitoring Dashboard' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  );
}

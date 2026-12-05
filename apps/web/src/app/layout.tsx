import type { ReactNode } from 'react';
import { loadEnv } from '../config/env';
import { AuthProvider } from '../lib/auth';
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
        <AuthProvider
          baseUrl={env.NEXT_PUBLIC_API_BASE_URL}
          supabaseUrl={env.NEXT_PUBLIC_SUPABASE_URL}
          supabaseAnonKey={env.NEXT_PUBLIC_SUPABASE_ANON_KEY}
        >
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}

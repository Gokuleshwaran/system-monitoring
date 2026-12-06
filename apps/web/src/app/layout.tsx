import type { ReactNode } from 'react';
import { loadEnv } from '../config/env';
import { AuthProvider } from '../lib/auth';
import '../styles/tokens.css';
import '../styles/globals.css';

// The public settings are read from the server's environment on every request, not frozen into the build, so one
// built image serves every environment (E10-8). An invalid value exits with code 1 and a safe message.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'System Monitoring Dashboard' };

export default function RootLayout({ children }: { children: ReactNode }) {
  const env = loadEnv();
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

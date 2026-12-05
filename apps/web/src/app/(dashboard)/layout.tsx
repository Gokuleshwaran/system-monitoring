import type { ReactNode } from 'react';
import { AppShell } from '../../components/app-shell';
import { RequireAuth } from '../../lib/auth';

// Every page in this group needs a signed-in user whose account the API has accepted (E8-4), and is shown inside the
// app shell (E8-5).
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <AppShell>{children}</AppShell>
    </RequireAuth>
  );
}

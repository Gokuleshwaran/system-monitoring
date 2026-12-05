import type { ReactNode } from 'react';
import { RequireAuth } from '../../lib/auth';

// Every page in this group needs a signed-in user whose account the API has accepted (E8-4).
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <RequireAuth>{children}</RequireAuth>;
}

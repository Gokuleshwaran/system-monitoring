import type { ReactNode } from 'react';
import { AdminOnly } from '../../../components/app-shell';

// Every page under /admin is for administrators (E8-5); the API enforces it as well.
export default function AdminLayout({ children }: { children: ReactNode }) {
  return <AdminOnly>{children}</AdminOnly>;
}

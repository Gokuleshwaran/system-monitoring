'use client';

// Wraps the admin pages (E8-5): a viewer who opens an admin address sees a clear "admin only" page and none of the
// page's content. The API still answers 403 to a viewer; this only avoids showing an empty or broken page.
import type { ReactNode } from 'react';
import { useCurrentMe } from '../../lib/auth';

export function AdminOnly({ children }: { children: ReactNode }) {
  const me = useCurrentMe();
  if (me.role !== 'admin') {
    return (
      <section>
        <h1>Administrators only</h1>
        <p>Your account has the viewer role and cannot open this page.</p>
      </section>
    );
  }
  return <>{children}</>;
}

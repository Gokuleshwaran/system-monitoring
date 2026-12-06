'use client';

// The pages of the selected machine (E8-12). Only pages that exist are listed; each build adds its tab here.
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCurrentMe } from '../../lib/auth';
import { useSelectedMachine } from './machine-scope';
import styles from './machine-scope.module.css';

const TABS = [
  { suffix: '', label: 'Overview' },
  { suffix: '/history', label: 'History' },
  { suffix: '/processes', label: 'Processes' },
  { suffix: '/alerts', label: 'Alerts' },
  { suffix: '/recommendations', label: 'Recommendations' },
  { suffix: '/settings', label: 'Settings', adminOnly: true },
] as const;

export function MachineTabs() {
  const { ip } = useSelectedMachine();
  const pathname = usePathname();
  const { role } = useCurrentMe();
  const base = `/machines/${encodeIpForPath(ip)}`;
  return (
    <nav aria-label="Machine pages" className={styles.tabs}>
      {TABS.filter((tab) => !('adminOnly' in tab) || role === 'admin').map(
        (tab) => {
          const href = `${base}${tab.suffix}`;
          const current =
            tab.suffix === ''
              ? pathname === base || pathname === `${base}/`
              : pathname.startsWith(href);
          return (
            <Link
              key={tab.label}
              href={href}
              aria-current={current ? 'page' : undefined}
            >
              {tab.label}
            </Link>
          );
        },
      )}
    </nav>
  );
}

'use client';

// The app shell (E8-5): top bar with the machine in context, the last-updated indicator and the user menu, a sidebar
// with role-aware navigation, and the main landmark that the skip link points to. Below 48rem the sidebar collapses
// behind a Menu button (the responsive details are finished in E8-19). Light and dark colours follow the operating
// system through the CSS variables of `styles/tokens.css`.
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useAuth, useCurrentMe } from '../../lib/auth';
import { MachineSelector } from '../machine-selector/machine-selector';
import { OfflineBanner } from '../states';
import styles from './app-shell.module.css';
import { LastUpdatedIndicator, LastUpdatedProvider } from './last-updated';
import { machineIpFromPath } from './machine-path';
import { NAV_ITEMS, navItemsFor } from './nav-items';
import type { NavItem } from './nav-items';

function isActive(pathname: string, href: string): boolean {
  return href === '/'
    ? pathname === '/' || pathname.startsWith('/machines')
    : pathname === href || pathname.startsWith(`${href}/`);
}

function NavList({
  label,
  items,
  pathname,
}: {
  label: string;
  items: NavItem[];
  pathname: string;
}) {
  if (items.length === 0) return null;
  return (
    <>
      <h2 className={styles.navHeading}>{label}</h2>
      <ul className={styles.navList}>
        {items.map((item) => (
          <li key={item.href}>
            <Link
              href={item.href}
              aria-current={isActive(pathname, item.href) ? 'page' : undefined}
              className={styles.navLink}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

export function AppShell({
  children,
  items = NAV_ITEMS,
}: {
  children: ReactNode;
  /** The navigation entries (tests pass their own). */
  items?: readonly NavItem[];
}) {
  const me = useCurrentMe();
  const { signOut } = useAuth();
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const machineIp = machineIpFromPath(pathname);
  const visible = navItemsFor(me.role, items);

  // Choosing a page closes the collapsed menu.
  useEffect(() => setMenuOpen(false), [pathname]);

  return (
    <LastUpdatedProvider>
      <div className={styles.shell}>
        <header className={styles.topbar}>
          <button
            type="button"
            className={styles.menuButton}
            aria-expanded={menuOpen}
            aria-controls="primary-nav"
            onClick={() => setMenuOpen((open) => !open)}
          >
            Menu
          </button>
          <p className={styles.brand}>System Monitoring</p>
          <p className={styles.machine} aria-label="Selected machine">
            {machineIp === null ? (
              'No machine selected'
            ) : (
              <>
                Machine <strong>{machineIp}</strong>
              </>
            )}
          </p>
          <MachineSelector />
          <div className={styles.spacer} />
          <LastUpdatedIndicator />
          <details className={styles.userMenu}>
            <summary>
              {me.display_name ?? 'Account'} <span>({me.role})</span>
            </summary>
            <button type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          </details>
        </header>
        <div className={styles.banner}>
          <OfflineBanner />
        </div>
        <nav
          id="primary-nav"
          aria-label="Primary"
          className={styles.sidebar}
          data-open={menuOpen}
        >
          <NavList
            label="Monitoring"
            items={visible.filter((item) => item.group === 'main')}
            pathname={pathname}
          />
          <NavList
            label="Administration"
            items={visible.filter((item) => item.group === 'admin')}
            pathname={pathname}
          />
        </nav>
        <main id="main" className={styles.content}>
          {children}
        </main>
      </div>
    </LastUpdatedProvider>
  );
}

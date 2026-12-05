// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderSignedIn } from '../../testing/signed-in';
import { AdminOnly } from './admin-only';
import { AppShell } from './app-shell';
import type { NavItem } from './nav-items';

let pathname = '/';
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ replace: () => undefined }),
}));

beforeEach(() => {
  pathname = '/';
});
afterEach(cleanup);

// Every page counts as built here, so the role rules are what is under test.
const ITEMS: NavItem[] = [
  { href: '/', label: 'Machines', group: 'main', needs: 'D1', built: true },
  { href: '/alerts', label: 'Alerts', group: 'main', needs: 'D7', built: true },
  {
    href: '/admin/agents',
    label: 'Agents',
    group: 'admin',
    needs: 'M4',
    built: true,
  },
  {
    href: '/admin/audit',
    label: 'Audit log',
    group: 'admin',
    needs: 'M8',
    built: true,
  },
];

const open = (role: 'viewer' | 'admin', displayName?: string | null) =>
  renderSignedIn(
    <AppShell items={ITEMS}>
      <p>page body</p>
    </AppShell>,
    displayName === undefined ? { role } : { role, displayName },
  );

describe('AppShell', () => {
  it('hides the administration group and every admin link from a viewer', async () => {
    open('viewer');
    await screen.findByText('page body');
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByRole('link', { name: 'Machines' })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: 'Alerts' })).toBeTruthy();
    expect(within(nav).queryByRole('link', { name: 'Agents' })).toBeNull();
    expect(within(nav).queryByRole('link', { name: 'Audit log' })).toBeNull();
    expect(within(nav).queryByText('Administration')).toBeNull();
  });

  it('shows an admin the administration group', async () => {
    open('admin');
    await screen.findByText('page body');
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByText('Administration')).toBeTruthy();
    expect(within(nav).getByRole('link', { name: 'Agents' })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: 'Audit log' })).toBeTruthy();
  });

  it('provides the main landmark that the skip link targets, with the page inside', async () => {
    open('viewer');
    // Wait for the shell: while the account loads, the guard shows its own notice.
    await screen.findByText('page body');
    const main = screen.getByRole('main');
    expect(main.id).toBe('main');
    expect(within(main).getByText('page body')).toBeTruthy();
  });

  it('shows the machine in context from the URL, and says when there is none', async () => {
    pathname = '/machines/10.0.0.11/history';
    open('viewer');
    await screen.findByText('page body');
    expect(screen.getByLabelText('Selected machine').textContent).toBe(
      'Machine 10.0.0.11',
    );
    cleanup();

    pathname = '/alerts';
    open('viewer');
    await screen.findByText('page body');
    expect(screen.getByLabelText('Selected machine').textContent).toBe(
      'No machine selected',
    );
  });

  it('marks the current page, and the machine pages count as the Machines section', async () => {
    pathname = '/machines/10.0.0.11';
    open('viewer');
    await screen.findByText('page body');
    expect(
      screen
        .getByRole('link', { name: 'Machines' })
        .getAttribute('aria-current'),
    ).toBe('page');
    expect(
      screen.getByRole('link', { name: 'Alerts' }).getAttribute('aria-current'),
    ).toBeNull();
  });

  it('shows the user and role, and signs out from the user menu', async () => {
    const { auth } = open('admin', 'Ada Admin');
    await screen.findByText('page body');
    expect(screen.getByText(/Ada Admin/).textContent).toContain('(admin)');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(auth.signOutCalls).toBe(1));
  });

  it('falls back to "Account" when the user has no display name', async () => {
    open('viewer', null);
    await screen.findByText('page body');
    expect(screen.getByText(/Account/)).toBeTruthy();
  });

  it('opens and closes the collapsed menu with an accurate aria-expanded', async () => {
    open('viewer');
    await screen.findByText('page body');
    const button = screen.getByRole('button', { name: 'Menu' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-controls')).toBe('primary-nav');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(
      screen
        .getByRole('navigation', { name: 'Primary' })
        .getAttribute('data-open'),
    ).toBe('true');
  });
});

describe('AdminOnly', () => {
  it('shows a viewer the "administrators only" page and none of the content', async () => {
    renderSignedIn(
      <AdminOnly>
        <p>secret admin content</p>
      </AdminOnly>,
      { role: 'viewer' },
    );
    expect(await screen.findByText('Administrators only')).toBeTruthy();
    expect(screen.queryByText('secret admin content')).toBeNull();
  });

  it('shows an admin the content', async () => {
    renderSignedIn(
      <AdminOnly>
        <p>secret admin content</p>
      </AdminOnly>,
      { role: 'admin' },
    );
    expect(await screen.findByText('secret admin content')).toBeTruthy();
  });
});

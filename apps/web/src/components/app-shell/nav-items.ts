// The navigation of the dashboard (E8-5). Each item names the endpoint it is for; whether a role sees the item comes
// from the role matrix of the contracts, so the menu and the API can never disagree about who may do what. `built`
// is switched on by the story that adds the page, so the menu never links to a page that does not exist yet.
import { roleMatrix } from '@smd/api-contracts';

export type NavGroup = 'main' | 'admin';
export type Role = 'viewer' | 'admin';

export interface NavItem {
  readonly href: string;
  readonly label: string;
  readonly group: NavGroup;
  /** The contract endpoint behind the page (`D1`, `M4`, ...). */
  readonly needs: string;
  readonly built: boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { href: '/', label: 'Machines', group: 'main', needs: 'D1', built: true },
  {
    href: '/alerts',
    label: 'Alerts',
    group: 'main',
    needs: 'D7',
    built: false,
  },
  {
    href: '/recommendations',
    label: 'Recommendations',
    group: 'main',
    needs: 'D10',
    built: false,
  },
  {
    href: '/admin/tokens',
    label: 'Enrollment tokens',
    group: 'admin',
    needs: 'M2',
    built: false,
  },
  {
    href: '/admin/agents',
    label: 'Agents',
    group: 'admin',
    needs: 'M4',
    built: false,
  },
  {
    href: '/admin/defaults',
    label: 'Default settings',
    group: 'admin',
    needs: 'S3',
    built: false,
  },
  {
    href: '/admin/audit',
    label: 'Audit log',
    group: 'admin',
    needs: 'M8',
    built: false,
  },
];

export function navItemsFor(
  role: Role,
  items: readonly NavItem[] = NAV_ITEMS,
  options: { includeUnbuilt?: boolean } = {},
): NavItem[] {
  const allowed = new Set(roleMatrix()[role]);
  return items.filter(
    (item) =>
      allowed.has(item.needs) &&
      (item.built || options.includeUnbuilt === true),
  );
}

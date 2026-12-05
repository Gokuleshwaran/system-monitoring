import { ALL_CONTRACTS } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import { NAV_ITEMS, navItemsFor } from './nav-items';

const hrefs = (items: { href: string }[]) => items.map((item) => item.href);

describe('navItemsFor', () => {
  it('names only endpoints that exist in the contracts', () => {
    const ids = new Set(ALL_CONTRACTS.map((contract) => contract.id));
    for (const item of NAV_ITEMS)
      expect(ids.has(item.needs), item.href).toBe(true);
  });

  it('hides every admin item from a viewer, whatever the page is built', () => {
    const viewer = navItemsFor('viewer', NAV_ITEMS, { includeUnbuilt: true });
    expect(viewer.some((item) => item.group === 'admin')).toBe(false);
    expect(hrefs(viewer)).toEqual(['/', '/alerts', '/recommendations']);
  });

  it('shows an admin the monitoring and the administration items', () => {
    const admin = navItemsFor('admin', NAV_ITEMS, { includeUnbuilt: true });
    expect(hrefs(admin)).toEqual(NAV_ITEMS.map((item) => item.href));
  });

  it('leaves out pages that are not built yet, by default', () => {
    for (const role of ['viewer', 'admin'] as const) {
      for (const item of navItemsFor(role)) expect(item.built).toBe(true);
    }
  });
});

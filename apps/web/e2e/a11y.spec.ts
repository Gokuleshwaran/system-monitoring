import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { installBackend, signIn } from './support/backend';
import type { Role } from './support/backend';

// WCAG 2.1 A and AA rules, in both colour schemes and at a desktop and a phone width.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const PAGES: readonly { path: string; ready: string; role: Role }[] = [
  { path: '/', ready: 'Machines', role: 'viewer' },
  { path: '/machines/192.0.2.10', ready: '192.0.2.10', role: 'viewer' },
  { path: '/machines/192.0.2.10/history', ready: 'History', role: 'viewer' },
  {
    path: '/machines/192.0.2.10/processes',
    ready: 'Processes',
    role: 'viewer',
  },
  { path: '/machines/192.0.2.10/alerts', ready: 'Alerts', role: 'viewer' },
  { path: '/alerts', ready: 'Alerts', role: 'viewer' },
  { path: '/recommendations', ready: 'Recommendations', role: 'viewer' },
  { path: '/machines/192.0.2.10/settings', ready: 'Settings', role: 'admin' },
  { path: '/admin/tokens', ready: 'Enrollment tokens', role: 'admin' },
  { path: '/admin/agents', ready: 'Agents', role: 'admin' },
  { path: '/admin/audit', ready: 'Audit log', role: 'admin' },
  { path: '/admin/defaults', ready: 'Default', role: 'admin' },
];

async function violations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map(
    (v) =>
      `${v.id} (${v.impact}): ${v.nodes
        .slice(0, 3)
        .map((n) => n.target.join(' '))
        .join(' | ')}`,
  );
}

for (const scheme of ['light', 'dark'] as const) {
  for (const [name, size] of [
    ['desktop', { width: 1280, height: 800 }],
    ['phone', { width: 375, height: 700 }],
  ] as const) {
    test.describe(`${scheme} ${name}`, () => {
      test.use({ colorScheme: scheme, viewport: size });

      test('login page', async ({ page }) => {
        await installBackend(page);
        await page.goto('/login');
        await expect(
          page.getByRole('heading', { name: 'Sign in' }),
        ).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });

      for (const target of PAGES) {
        test(target.path, async ({ page }) => {
          await installBackend(page, { role: target.role });
          await signIn(page);
          await page.goto(target.path);
          await expect(
            page
              .getByRole('heading', { name: new RegExp(target.ready) })
              .first(),
          ).toBeVisible();
          // Let the data and charts settle before the scan.
          await page.waitForLoadState('networkidle');
          expect(await violations(page)).toEqual([]);
        });
      }
    });
  }
}

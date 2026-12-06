import { expect, test } from '@playwright/test';
import { installBackend, signIn } from './support/backend';

test('a signed-out visitor is sent to the login page', async ({ page }) => {
  await installBackend(page);
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('a viewer signs in, sees the machines and opens one by its IP address', async ({
  page,
}) => {
  const seen: string[] = [];
  await installBackend(page, { seen });
  await signIn(page);

  await expect(page.getByRole('heading', { name: 'Machines' })).toBeVisible();
  await page.getByRole('link', { name: '192.0.2.10' }).click();
  await expect(page).toHaveURL(/\/machines\/192\.0\.2\.10$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    '192.0.2.10',
  );
  await expect(page.getByRole('region', { name: 'CPU' })).toBeVisible();
  expect(seen).toContain('GET /machines/192.0.2.10/metrics/latest');
});

test('a viewer sees no administration menu, an admin does', async ({
  page,
}) => {
  await installBackend(page, { role: 'viewer' });
  await signIn(page);
  await expect(page.getByRole('link', { name: 'Alerts' })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Enrollment tokens' }),
  ).toHaveCount(0);
});

test('an admin sees the administration menu and its pages', async ({
  page,
}) => {
  await installBackend(page, { role: 'admin' });
  await signIn(page);
  await page.getByRole('link', { name: 'Enrollment tokens' }).click();
  await expect(
    page.getByRole('heading', { name: 'Enrollment tokens' }),
  ).toBeVisible();
});

test('a failing API shows the error with a request id and a retry', async ({
  page,
}) => {
  await installBackend(page, { failing: ['/machines'] });
  await signIn(page);
  const alert = page.locator('[role=alert]', {
    hasText: 'Could not load the machine list',
  });
  await expect(alert).toContainText('Could not load the machine list');
  await expect(alert).toContainText('e2e-request');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('going offline shows the banner', async ({ page, context }) => {
  await installBackend(page);
  await signIn(page);
  await context.setOffline(true);
  await expect(page.getByText('You are offline.')).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText('You are offline.')).toHaveCount(0);
});

test('an IPv6 address in the URL is named in its canonical form and refused (release 1 is IPv4 only)', async ({
  page,
}) => {
  const seen: string[] = [];
  await installBackend(page, { seen });
  await signIn(page);
  seen.length = 0;
  // An upper-case, uncompressed spelling is shown canonically; the API is never asked about it.
  await page.goto('/machines/2001%3A0DB8%3A0%3A0%3A0%3A0%3A0%3A1');
  await expect(
    page.getByRole('heading', { name: 'Unsupported address' }),
  ).toBeVisible();
  await expect(page.getByText(/2001:db8::1 is an IPv6 address/)).toBeVisible();
  expect(seen.filter((x) => x.includes('2001'))).toEqual([]);
});

test('a malformed IP in the address is refused without asking the API', async ({
  page,
}) => {
  const seen: string[] = [];
  await installBackend(page, { seen });
  await signIn(page);
  seen.length = 0;
  await page.goto('/machines/not-an-ip');
  await expect(page.getByText(/not a valid IP address/i)).toBeVisible();
  expect(seen.filter((s) => s.includes('not-an-ip'))).toEqual([]);
});

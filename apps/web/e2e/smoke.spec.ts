import { expect, test } from '@playwright/test';

// The dev server runs without Supabase settings, so these check the not-configured states of the guarded pages.
test('the dashboard says that sign-in is not configured instead of showing data', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('not configured');
  await expect(
    page.getByRole('heading', { name: 'System Monitoring Dashboard' }),
  ).toHaveCount(0);
});

test('the login page loads and explains that sign-in is not configured', async ({
  page,
}) => {
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('not configured');
});

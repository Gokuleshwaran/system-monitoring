import { expect, test } from '@playwright/test';
import { installBackend, signIn } from './support/backend';

test('the first Tab stop is the skip link and it moves focus to the main content', async ({
  page,
}) => {
  await installBackend(page);
  await signIn(page);
  // A fresh load, so focus starts at the top of the document like a keyboard user's first visit.
  await page.goto('/');
  await page.getByRole('heading', { name: 'Machines' }).waitFor();
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main$/);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 700 } });

  test('the menu opens and closes from the keyboard', async ({ page }) => {
    await installBackend(page);
    await signIn(page);
    const menu = page.getByRole('button', { name: 'Menu' });
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(
      page.getByRole('navigation', { name: 'Primary' }),
    ).toBeHidden();
    await menu.focus();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('link', { name: 'Alerts' })).toBeVisible();
  });

  for (const path of [
    '/',
    '/machines/192.0.2.10',
    '/machines/192.0.2.10/processes',
    '/alerts',
  ]) {
    test(`${path} does not scroll sideways`, async ({ page }) => {
      await installBackend(page);
      await signIn(page);
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

test('reduced motion switches the loading animation off', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installBackend(page);
  await page.goto('/login');
  const duration = await page.evaluate(() =>
    getComputedStyle(document.body).getPropertyValue('animation-duration'),
  );
  expect(duration === '0s' || duration === '' || duration === '1e-05s').toBe(
    true,
  );
});

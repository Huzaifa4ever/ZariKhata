import { test as setup, expect } from '@playwright/test';

/**
 * Sign in once; every other test reuses the saved session.
 *
 * Credentials come from the environment, defaulting to the ones the README's
 * seed command creates. Nothing secret lives here, and nothing here runs
 * against anything but a local development database.
 */
const USERNAME = process.env.E2E_USERNAME ?? 'owner';
const PASSWORD = process.env.E2E_PASSWORD ?? 'ChangeMe123!';

setup('sign in', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Username').fill(USERNAME);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();

  // The sidebar only exists once a session is real, so this is the honest
  // signal that the login worked rather than a timeout dressed as success.
  await expect(page.getByRole('link', { name: 'Dashboard' })).toBeVisible({ timeout: 20_000 });

  await page.context().storageState({ path: 'e2e/.auth/owner.json' });
});

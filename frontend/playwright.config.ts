import { defineConfig, devices } from '@playwright/test';

/**
 * Layout tests, in a real browser.
 *
 * The vitest suite runs in jsdom, which has no layout engine: it cannot tell
 * you that a button sits past the right edge of the screen. That gap shipped a
 * real bug - the five period buttons on Reports formed one unbreakable row, so
 * on a 360px phone "Custom..." was rendered off-screen with nothing to scroll
 * it into view. Custom date ranges were unreachable on a phone, and everything
 * was green: types checked, 220 tests passed.
 *
 * These tests measure the rendered page at the widths the shop actually uses.
 * They need a browser, so they are kept out of `npm test` and run with
 * `npm run test:e2e`.
 */
const PORT = 5173;

export default defineConfig({
  testDir: './e2e',
  // Layout is deterministic; a retry would only hide a flake worth seeing.
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? 'list' : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    // Signs in once and saves the session, so the sweep does not log in
    // fourteen times.
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    {
      name: 'responsive',
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], storageState: 'e2e/.auth/owner.json' },
    },
  ],
  // Both halves of the app, started only if they are not already up, so a
  // developer with `npm run dev` running does not get a second copy.
  webServer: [
    {
      command: 'npm run dev --workspace backend',
      cwd: '..',
      url: 'http://localhost:4000/api/health',
      reuseExistingServer: true,
      timeout: 120_000,
    },
    {
      command: 'npm run dev',
      url: `http://localhost:${PORT}`,
      reuseExistingServer: true,
      timeout: 120_000,
    },
  ],
});

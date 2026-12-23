import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * Frontend tests.
 *
 * Separate from vite.config.ts so the dev server config stays about serving
 * the app, and because the test run needs the React plugin for JSX plus a DOM
 * that the browser build must never carry.
 *
 * The suite exists because of what actually shipped broken: every bug that
 * reached production from this UI was pure arithmetic or date handling -
 * a discount counted twice in a total, an invoice date a day early - none of
 * which the backend suite could ever catch, because the server faithfully
 * stored whatever the browser sent it.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
    css: false,
    // The app's dates are Asia/Karachi by rule, not by whatever machine the
    // tests happen to run on. Pinning UTC here means a test that passes on a
    // laptop in Lahore also passes in CI - and that a timezone bug cannot
    // hide behind the two dates agreeing locally.
    env: { TZ: 'UTC' },
  },
});

import { test, expect, type Page } from '@playwright/test';

/**
 * Every page, at every width the shop actually uses.
 *
 * Two rules are checked, and between them they describe what "responsive"
 * means here better than any screenshot would:
 *
 *   1. The page never scrolls sideways. A horizontal scrollbar on the whole
 *      document is always a layout mistake, never a design.
 *
 *   2. Nothing you are meant to press ends up off the side of the screen.
 *      Two things are allowed past the right edge: cells inside a wide table,
 *      which scrolls inside its own card, and the navigation strip a phone
 *      shows along the top. Every other control - every filter, toggle, date
 *      box and button - has to be on the screen.
 *
 * The second rule is the one that matters. It is phrased as a property rather
 * than as a list of known-bad elements, so it keeps holding as the pages
 * change, and it is exactly what was missing when the Reports period picker
 * put "Custom..." off the side of a 360px phone with nothing to scroll.
 */

/** The real devices this shop is used on, smallest first. */
const WIDTHS = [
  { w: 320, h: 568, label: '320 - smallest phones' },
  { w: 360, h: 800, label: '360 - common Android' },
  { w: 375, h: 812, label: '375 - iPhone SE and mini' },
  { w: 414, h: 896, label: '414 - large phones' },
  { w: 768, h: 1024, label: '768 - tablet' },
  { w: 1024, h: 768, label: '1024 - small laptop' },
  { w: 1366, h: 768, label: '1366 - common laptop' },
  { w: 1920, h: 1080, label: '1920 - desktop' },
];

const PAGES = [
  ['Dashboard', '/'],
  ['Sales', '/sales'],
  ['Purchases', '/purchases'],
  ['Products', '/products'],
  ['Farmers', '/farmers'],
  ['Companies', '/suppliers'],
  ['Expenses', '/expenses'],
  ['Company Ledger', '/company-ledger'],
  ['Accounts', '/accounts'],
  ['Reports', '/reports'],
  ['Tasks', '/tasks'],
  ['Users', '/users'],
  ['Salaries', '/salaries'],
  ['Settings', '/settings'],
] as const;

interface Finding {
  pageWidth: number;
  viewport: number;
  documentOverflows: boolean;
  unreachable: Array<{ label: string; right: number; selector: string }>;
}

/**
 * Measure the rendered page. Runs in the browser, where layout actually
 * exists - which is the whole reason these tests are not in the vitest suite.
 */
async function measure(page: Page): Promise<Finding> {
  return page.evaluate(() => {
    const de = document.documentElement;
    const viewport = de.clientWidth;

    /**
     * Is this control allowed to sit past the right edge?
     *
     * Only two things earn that: a cell inside a wide table, which scrolls
     * inside its own card, and the navigation strip a phone shows along the
     * top, which is a deliberate horizontal scroller.
     *
     * An earlier version of this asked the looser question "does it have any
     * ancestor that scrolls sideways" - and it passed on the very bug these
     * tests exist for, because the period buttons happen to share a card with
     * a wide report table. The card scrolled, so the button counted as
     * reachable, while in practice nobody would ever find it. A filter, a
     * toggle or a date picker belongs on the screen.
     */
    const mayOverflow = (el: Element): boolean =>
      el.closest('table') !== null || el.closest('.sidebar') !== null;

    const describe = (el: Element) => {
      const cls = String((el as HTMLElement).className || '').split(' ').filter(Boolean).slice(0, 2).join('.');
      return el.tagName.toLowerCase() + (cls ? `.${cls}` : '');
    };

    const unreachable: Array<{ label: string; right: number; selector: string }> = [];
    document.querySelectorAll('button, a, input, select, [role="button"], [role="switch"]').forEach((el) => {
      const rect = el.getBoundingClientRect();
      // Skip anything not rendered at all - hidden inputs, collapsed menus.
      if (rect.width === 0 || rect.height === 0) return;
      if (rect.right <= viewport + 1) return;
      if (mayOverflow(el)) return;

      unreachable.push({
        label: (el.textContent || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '')
          .trim()
          .slice(0, 40) || describe(el),
        right: Math.round(rect.right),
        selector: describe(el),
      });
    });

    return {
      pageWidth: de.scrollWidth,
      viewport,
      documentOverflows: de.scrollWidth > viewport + 1,
      unreachable,
    };
  });
}

for (const [name, path] of PAGES) {
  test.describe(`${name} (${path})`, () => {
    for (const { w, h, label } of WIDTHS) {
      test(`fits at ${label}`, async ({ page }) => {
        await page.setViewportSize({ width: w, height: h });
        await page.goto(path);
        // The shell is the signal that React has rendered something real.
        await page.locator('.sidebar, .content').first().waitFor({ timeout: 20_000 });
        // Queries settle and any width-dependent layout runs.
        await page.waitForTimeout(600);

        const found = await measure(page);

        expect(
          found.documentOverflows,
          `${name} scrolls sideways at ${w}px (document is ${found.pageWidth}px wide)`,
        ).toBe(false);

        expect(
          found.unreachable,
          `${name} at ${w}px puts controls off the side of the screen, where they cannot be pressed: ` +
            found.unreachable.map((u) => `"${u.label}" (${u.selector}, right edge ${u.right}px)`).join('; '),
        ).toEqual([]);
      });
    }
  });
}

/**
 * The specific bug, pinned by name.
 *
 * The sweep above would catch it again, but only as "some control is
 * off-screen". This says which one and why it mattered: without a custom date
 * range, a shopkeeper on a phone cannot run a report for any period the four
 * preset buttons do not cover.
 */
test.describe('the Reports period picker', () => {
  for (const { w, h, label } of WIDTHS.filter((v) => v.w <= 414)) {
    test(`offers every period at ${label}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h });
      await page.goto('/reports');

      for (const period of ['This month', 'Last month', 'This year', 'Last year', 'Custom']) {
        const button = page.getByRole('button', { name: new RegExp(`^${period}`) }).first();
        await expect(button, `"${period}" is missing at ${w}px`).toBeVisible();

        // Visible is not the same as reachable: the bug rendered the button
        // perfectly, just past the edge of the screen.
        const box = await button.boundingBox();
        expect(box, `"${period}" has no box at ${w}px`).not.toBeNull();
        expect(
          box!.x + box!.width,
          `"${period}" sits past the right edge at ${w}px - a phone cannot tap it`,
        ).toBeLessThanOrEqual(w + 1);
      }
    });
  }

  test('a custom range can actually be chosen on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto('/reports');
    await page.getByRole('button', { name: /^Custom/ }).first().click();
    // Choosing it reveals the two date boxes; if it were off-screen the click
    // above would have failed outright.
    await expect(page.locator('input[type="date"]').first()).toBeVisible();
  });
});

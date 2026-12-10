/**
 * Component: E2E regression #671 (the header's user menu closes on an outside click and on Escape)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Default flags. Signed in as the bootstrap admin, on the home page:
 *   1  1280 px, light: open the avatar menu (shot), click outside, the menu is gone and stays gone
 *      300 ms later; open it again, press Escape, the menu is gone and the avatar button has focus
 *   2  375 px, dark:   the same
 * The outside click lands on a blank spot at the left edge (its element is recorded) and must not navigate.
 * Snapshots come before the checks (`expect.soft`), so a run on an older image still leaves its shots.
 */

import { test, expect, type Browser, type Page } from '@playwright/test';
import { evidencePath, snap, writeEvidence, settleAnimations } from '../../lib/harness';

const DIR = '671';

async function session(browser: Browser, opts: { width: number; height: number; dark: boolean }) {
  const ctx = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
    viewport: { width: opts.width, height: opts.height },
    colorScheme: opts.dark ? 'dark' : 'light',
    storageState: evidencePath('storage-state.json'),
  });
  return { ctx, page: await ctx.newPage() };
}

async function menuFlow(page: Page, tag: string) {
  await page.goto('/');
  const avatar = page.locator('header div.relative.flex-shrink-0 > button');
  const logout = page.getByRole('button', { name: 'Logout', exact: true });
  await expect(avatar).toBeVisible({ timeout: 30_000 });
  const gone = () => logout.waitFor({ state: 'detached', timeout: 2_000 }).then(() => true, () => false);

  await avatar.click();
  await expect(logout).toBeVisible();
  await settleAnimations(page);
  await snap(page, DIR, `${tag}-menu-open`);

  const url = page.url();
  const spot = { x: 4, y: 400 };
  const outsideTarget = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return el ? `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(' ').join('.')}` : ''}` : 'none';
  }, spot);
  await page.mouse.click(spot.x, spot.y);
  const goneAfterOutside = await gone();
  await page.waitForTimeout(300);
  const goneAfter300 = (await logout.count()) === 0;
  const urlUnchanged = page.url() === url;

  await avatar.click();
  const reopened = await logout.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false);
  await page.keyboard.press('Escape');
  const goneAfterEscape = await gone();
  const avatarFocused = await avatar.evaluate((el) => el === document.activeElement);

  return { outsideTarget, goneAfterOutside, goneAfter300, urlUnchanged, reopened, goneAfterEscape, avatarFocused };
}

test('671: the header user menu closes on an outside click and on Escape', async ({ browser }) => {
  const result: Record<string, Awaited<ReturnType<typeof menuFlow>>> = {};
  for (const opts of [
    { width: 1280, height: 800, dark: false, tag: '1280-light' },
    { width: 375, height: 812, dark: true, tag: '375-dark' },
  ]) {
    const { ctx, page } = await session(browser, opts);
    result[opts.tag] = await menuFlow(page, opts.tag);
    await ctx.close();
  }
  writeEvidence(`${DIR}/result.json`, result);

  for (const r of Object.values(result)) {
    expect.soft(r.goneAfterOutside).toBe(true);
    expect.soft(r.goneAfter300).toBe(true);
    expect.soft(r.urlUnchanged).toBe(true);
    expect.soft(r.reopened).toBe(true);
    expect.soft(r.goneAfterEscape).toBe(true);
    expect.soft(r.avatarFocused).toBe(true);
  }
});

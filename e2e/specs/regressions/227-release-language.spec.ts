/**
 * Component: Release language filter and manual selection (#227)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Use --offline-fixtures --overrides abs-fake-metadata on a fresh stack.
 */

import { expect, test } from '@playwright/test';
import {
  evidencePath, execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, Rmab, settleAnimations, snap, waitFor,
} from '../../lib/harness';
import { psql, sqlStr } from './242-helpers';
import { blockedFor, grabCounts, loadScenario, status } from './332-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.use({ storageState: evidencePath('storage-state.json') });

test('#227: a single excluded release can still be selected manually', async ({ page }) => {
  await loadScenario({
    name: 'language-227',
    book: 'martian',
    releases: [{
      id: 'german', title: '{{author}} - {{title}} Unge k rzt [M4B]',
      fixture: 'martian-m4b', sizeMB: 300, seeders: 25, download: { completeMs: 600_000 },
    }],
  });
  const book = (await fakeArr.books()).martian;
  const admin = await Rmab.loginAdmin();
  const path = '/api/admin/settings/indexer-options';
  expect((await admin.get(path)).releaseLanguage.enabled).toBe(false);

  await page.goto('/admin/settings?tab=prowlarr');
  const toggle = page.getByRole('checkbox', { name: 'Filter audiobook releases by language' });
  await toggle.check();
  await page.getByLabel('Preferred language').selectOption('en');
  await page.getByLabel('Filtering mode').selectOption('strict');
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(path));
  await page.getByRole('button', { name: 'Save Settings' }).click();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(page.getByLabel('Preferred language')).toHaveValue('en');
  await expect(page.getByLabel('Filtering mode')).toHaveValue('strict');
  const controls = page.getByRole('group', { name: 'Release language', exact: true });
  await controls.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await settleAnimations(page);
  await controls.screenshot({ path: evidencePath('227', 'indexer-settings.png') });

  const id = (await admin.requestBook(book)).request.id;
  await waitFor('automatic search excluded the only result', async () =>
    status(id).startsWith('awaiting_search|All releases excluded by language filter') ? true : null,
    { timeoutMs: 180_000, intervalMs: 2_000 });
  expect(await grabCounts(['german'])).toEqual({ german: 0 });
  expect(blockedFor(id)).toEqual([]);

  await page.goto('/admin');
  await page.locator('tr', { hasText: book.title }).first().getByTitle('Actions').click();
  await page.getByRole('menuitem', { name: 'Interactive Search' }).click();
  const hint = page.getByText('German - manual only');
  await expect(hint).toBeVisible();
  await expect(hint).toHaveAttribute('title', /unge k rzt/);
  await settleAnimations(page);
  await snap(page, '227', 'interactive');
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(hint).toBeInViewport();
  await snap(page, '227', 'interactive-mobile');
  await page.getByRole('button', { name: 'Get', exact: true }).click();
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  await waitFor('manual grab', async () => (await grabCounts(['german'])).german === 1 ? true : null,
    { timeoutMs: 90_000, intervalMs: 2_000 });
});

test('#227: cover popup overrides English for one request, quick Request still uses English', async ({ page }) => {
  const admin = await Rmab.loginAdmin();
  const path = '/api/admin/settings/indexer-options';
  const options = await admin.get(path);
  const releaseLanguage = { ...options.releaseLanguage, enabled: true, preferred: 'en', mode: 'strict' };
  expect((await admin.raw('PUT', path, { ...options, releaseLanguage })).ok).toBe(true);

  const books = await fakeArr.books();
  const cases = [
    { key: 'phm', book: books.phm, fixture: 'phm-mp3', override: true },
    { key: 'artemis', book: books.artemis, fixture: 'artemis-mp3', override: false },
  ];
  await loadScenario({
    name: 'request-languages-227',
    releases: cases.flatMap(({ key, fixture }) => ['2004', 'English', 'Deutsch'].map(language => ({
      id: key + language, book: key, title: '{{author}} - {{title}} [' + language + '] [MP3]',
      fixture, sizeMB: 480, seeders: language === '2004' ? 500 : 18, download: { completeMs: 600_000 },
    }))),
  });

  const picker = page.getByRole('combobox', { name: 'Preferred language' });
  for (const { key, book, override } of cases) {
    const shown = { ...book, durationMinutes: book.runtimeMin, language: 'english' };
    await page.route(url => url.pathname === '/api/audiobooks/search', route =>
      route.fulfill({ json: { success: true, results: [shown], totalResults: 1, page: 1, hasMore: false } }));
    await page.route(url => url.pathname === '/api/audiobooks/' + book.asin, route =>
      route.fulfill({ json: { success: true, audiobook: shown, audibleBaseUrl: 'https://www.audible.com' } }));
    await page.goto('/search');
    await page.getByPlaceholder('Search by title, author, or narrator...').fill(book.title);
    const card = page.getByRole('button', { name: 'View details for ' + book.title + ' by ' + book.author }).first();
    await expect(card).toBeVisible();
    await expect(picker).toHaveCount(0);
    if (override) {
      // The details and search dialogs are both mounted. Real clicks detect a transparent
      // layer over the search dialog that a keyboard dismissal or DOM click would miss.
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 812 });
        await card.click({ position: { x: 30, y: 30 } });
        await picker.selectOption('de');
        await page.getByTitle('Interactive Search', { exact: true }).click();
        const heading = page.getByRole('heading', { name: 'Find Audiobook' });
        await expect(heading).toBeVisible();
        await expect(page.getByText('English - manual only', { exact: true })).toBeVisible();
        await expect(page.locator('span[title*="Preferred language: German"]'))
          .toHaveText(['German', 'Language unknown', 'English - manual only']);
        if (width === 1280) await snap(page, '227', 'preferred-first');
        const input = page.getByPlaceholder('Search title...');
        await input.click({ timeout: 5000 });
        await expect(input).toBeFocused();
        if (width === 375) {
          await input.fill('No matching release 227');
          await input.press('Enter');
          await expect(page.getByText('No results found', { exact: true })).toBeVisible();
        }
        await heading.locator('..').getByRole('button', { name: 'Close' }).click();
        await expect(heading).toHaveCount(0);
        await expect(picker).toHaveCount(0);
      }
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    const created = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/requests');
    if (override) {
      await card.click({ position: { x: 30, y: 30 } });
      await expect(picker).toHaveValue('');
      await picker.selectOption('de');
      await settleAnimations(page);
      await snap(page, '227', 'request-language');
      await page.setViewportSize({ width: 375, height: 812 });
      await expect(picker).toBeInViewport();
      await snap(page, '227', 'request-language-mobile');
      await page.getByRole('button', { name: 'Request Audiobook' }).click();
      await page.setViewportSize({ width: 1280, height: 720 });
    } else {
      await card.hover();
      await card.getByRole('button', { name: 'Request', exact: true }).click();
      await expect(picker).toHaveCount(0);
    }
    const response = await created;
    expect(response.status()).toBe(201);
    const id = (await response.json()).request.id;
    expect(psql("select coalesce(preferred_language, 'default') from requests where id = " + sqlStr(id)))
      .toBe(override ? 'de' : 'default');
    const wanted = key + (override ? 'Deutsch' : 'English');
    const other = key + (override ? 'English' : 'Deutsch');
    await waitFor('correct language grabbed for ' + key, async () =>
      (await grabCounts([wanted]))[wanted] === 1 ? true : null, { timeoutMs: 90_000, intervalMs: 2_000 });
    expect(await grabCounts([other, key + '2004'])).toEqual({ [other]: 0, [key + '2004']: 0 });
    expect((await admin.get(path)).releaseLanguage.preferred).toBe('en');
  }
});

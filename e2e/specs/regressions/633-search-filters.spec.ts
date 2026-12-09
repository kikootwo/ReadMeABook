/**
 * Component: E2E regression #633 (Title / Author / Narrator filters on Search)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Default flags: RMAB searches the live Audible catalog, as smoke does (public catalog data only).
 * Matching is Audible's, so only stable facts are asserted (expect.soft), and every answer is
 * recorded in 633-search-filters/result.json:
 *   1  API: keywords only; an author filter narrowing a common-word search (every author holds the
 *      filter, fewer results); a narrator filter alone; a title filter alone (how loose it is is
 *      recorded, not asserted); keywords plus an author filter; nothing to search for → 400.
 *   2  UI: "Filters" collapsed by default, opened with its button; an author filter narrows the
 *      keyword results; Clear filters brings the keyword results back; with a narrator filter,
 *      Load more asks for page 2 with the filter kept. PNG shots: 1280 light collapsed, open and
 *      empty, open with an author filter and results; 375 dark open with a filter.
 */

import { test, expect, type Page } from '@playwright/test';
import { evidencePath, loginAdminUi, Rmab, writeEvidence } from '../../lib/harness';

type Book = { asin: string; title: string; author: string; narrator?: string };
type SearchBody = { success: boolean; query: string; results: Book[]; totalResults: number; page: number; hasMore: boolean };

const DIR = '633-search-filters';
const KEYWORDS = 'dragon';
const AUTHOR = 'Paolini';
const NARRATOR = 'Ray Porter';
const TITLE = 'Dune';
const CARDS = 'article[aria-label^="View details for "]';

const result: Record<string, unknown> = {};
test.describe.configure({ mode: 'serial' });
test.afterAll(() => writeEvidence(`${DIR}/result.json`, result));

const has = (value: string | undefined, part: string) => (value || '').toLowerCase().includes(part.toLowerCase());
const summarize = (body: SearchBody) => ({
  count: body.results.length,
  hasMore: body.hasMore,
  books: body.results.map((b) => ({ asin: b.asin, title: b.title, author: b.author, narrator: b.narrator })),
});
const shot = (page: Page, name: string) => page.screenshot({ path: evidencePath(DIR, `${name}.png`), type: 'png', fullPage: false });
const searchParam = (url: string, name: string) => new URL(url).searchParams.get(name);
const isSearch = (url: string) => new URL(url).pathname === '/api/audiobooks/search';

test('catalog answers for keywords, each filter alone and filters with keywords', async () => {
  const rmab = await Rmab.loginAdmin();
  const search = (qs: string) => rmab.get<SearchBody>(`/api/audiobooks/search?${qs}`);

  const keywords = await search(`q=${KEYWORDS}&page=1`);
  result.keywordsOnly = { q: KEYWORDS, ...summarize(keywords) };
  expect.soft(keywords.results.length, 'keywords alone find books').toBeGreaterThan(0);

  const narrowed = await search(`q=${KEYWORDS}&author=${encodeURIComponent(AUTHOR)}&page=1`);
  const narrowedOff = narrowed.results.filter((b) => !has(b.author, AUTHOR));
  result.authorNarrowsKeywords = { q: KEYWORDS, author: AUTHOR, ...summarize(narrowed), authorsWithoutFilterText: narrowedOff.length };
  expect.soft(narrowed.results.length, 'author filter still finds books').toBeGreaterThan(0);
  expect.soft(narrowedOff, 'every author holds the filter text').toEqual([]);
  expect.soft(narrowed.results.length, 'author filter gives fewer results than keywords alone').toBeLessThan(keywords.results.length);

  const narrator = await search(`narrator=${encodeURIComponent(NARRATOR)}&page=1`);
  const narratorOff = narrator.results.filter((b) => !has(b.narrator, 'Porter'));
  result.narratorAlone = { narrator: NARRATOR, ...summarize(narrator), narratorsWithoutFilterText: narratorOff.length };
  expect.soft(narrator.results.length, 'narrator filter alone finds books').toBeGreaterThan(0);
  expect.soft(narratorOff, 'every narrator holds the filter text').toEqual([]);

  const title = await search(`title=${TITLE}&page=1`);
  const titleHits = title.results.filter((b) => has(b.title, TITLE)).length;
  result.titleAlone = {
    title: TITLE,
    ...summarize(title),
    titlesHoldingFilterText: titleHits,
    note: 'title= alone is loose at Audible: the share of titles holding the text is recorded, not asserted',
  };
  expect.soft(title.results.length, 'title filter alone finds books').toBeGreaterThan(0);

  const both = await search(`q=dune&author=${encodeURIComponent('Frank Herbert')}&page=1`);
  const duneOnly = await search('q=dune&page=1');
  const bothOff = both.results.filter((b) => !has(b.author, 'Herbert'));
  result.filtersWithKeywords = { q: 'dune', author: 'Frank Herbert', ...summarize(both), keywordsOnlyCount: duneOnly.results.length, authorsWithoutFilterText: bothOff.length };
  expect.soft(both.results.length, 'keywords plus author find books').toBeGreaterThan(0);
  expect.soft(bothOff, 'every author holds the filter text').toEqual([]);
  expect.soft(both.results.length, 'adding the author filter does not add results').toBeLessThanOrEqual(duneOnly.results.length);

  const refused = await Promise.all(['', 'q=&author=%20&narrator='].map(async (qs) => ({ qs, status: (await rmab.raw('GET', `/api/audiobooks/search?${qs}`)).status })));
  result.nothingToSearch = refused;
  for (const r of refused) expect.soft(r.status, `nothing to search for (${r.qs || 'no params'})`).toBe(400);
});

test('Search page: Filters disclosure, author filter, Clear filters, page 2 keeps a narrator filter', async ({ page }) => {
  const searchUrls: string[] = [];
  page.on('request', (r) => {
    if (isSearch(r.url())) searchUrls.push(r.url());
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await loginAdminUi(page);
  await page.goto('/search');

  const toggle = page.getByRole('button', { name: 'Filters', exact: true });
  const author = page.locator('#search-filter-author');
  const narrator = page.locator('#search-filter-narrator');
  const box = page.getByPlaceholder('Search by title, author, or narrator...');
  const cards = page.locator(CARDS);

  await test.step('collapsed by default, opened with its button', async () => {
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(author).toBeHidden();
    await shot(page, '1280-light-collapsed');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(author).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
    await shot(page, '1280-light-open-empty');
  });

  let keywordCount = 0;
  await test.step('an author filter narrows the keyword results', async () => {
    const first = page.waitForResponse((r) => isSearch(r.url()) && searchParam(r.url(), 'q') === KEYWORDS && !searchParam(r.url(), 'author'));
    await box.fill(KEYWORDS);
    await (await first).finished();
    await expect(cards.first()).toBeVisible({ timeout: 60_000 });
    keywordCount = await cards.count();

    const filtered = page.waitForResponse((r) => isSearch(r.url()) && searchParam(r.url(), 'author') === AUTHOR);
    await author.fill(AUTHOR);
    const body = (await (await filtered).json()) as SearchBody;
    await expect.poll(() => cards.count(), { timeout: 30_000 }).toBe(body.results.length);
    const shownAuthors = body.results.map((b) => b.author);
    result.uiAuthorFilter = { keywordCards: keywordCount, filteredCards: body.results.length, url: (await filtered).url(), shownAuthors };
    expect.soft(body.results.length, 'the filter narrows the cards').toBeLessThan(keywordCount);
    expect.soft(shownAuthors.filter((a) => !has(a, AUTHOR)), 'every card author holds the filter text').toEqual([]);
    await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, '1280-light-author-filter');
  });

  await test.step('Clear filters brings the keyword results back', async () => {
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(author).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
    await expect.poll(() => cards.count(), { timeout: 30_000 }).toBe(keywordCount);
    result.uiClear = { cardsAfterClear: await cards.count(), keywordCards: keywordCount };
  });

  await test.step('with a narrator filter, Load more asks for page 2 with the filter kept', async () => {
    const pageOne = page.waitForResponse((r) => isSearch(r.url()) && searchParam(r.url(), 'narrator') === NARRATOR && searchParam(r.url(), 'page') === '1');
    await box.fill('');
    await narrator.fill(NARRATOR);
    await (await pageOne).finished();
    await expect(cards.first()).toBeVisible({ timeout: 60_000 });
    const before = await cards.count();
    const more = page.getByRole('button', { name: 'Load more' });
    if (!(await more.isVisible())) {
      result.uiPage2 = { skipped: 'Audible returned a single page for the narrator filter', cards: before };
      expect.soft(false, 'a second page exists for the narrator filter').toBe(true);
      return;
    }
    const pageTwo = page.waitForResponse((r) => isSearch(r.url()) && searchParam(r.url(), 'page') === '2');
    await more.click();
    const url = (await pageTwo).url();
    await expect.poll(() => cards.count(), { timeout: 30_000 }).toBeGreaterThan(before);
    result.uiPage2 = { url, cardsBefore: before, cardsAfter: await cards.count() };
    expect.soft(searchParam(url, 'narrator'), 'page 2 keeps the narrator filter').toBe(NARRATOR);
    expect.soft(searchParam(url, 'q'), 'page 2 has no keywords').toBeNull();
  });

  await test.step('375 dark, panel open with a filter', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(narrator).toHaveValue(NARRATOR);
    const height = (await toggle.boundingBox())?.height ?? 0;
    result.toggleHeight375 = height;
    expect.soft(height, 'Filters button at least 44 px tall on a phone').toBeGreaterThanOrEqual(44);
    await shot(page, '375-dark-open-filter');
  });

  result.searchRequests = searchUrls.map((u) => new URL(u).search);
});

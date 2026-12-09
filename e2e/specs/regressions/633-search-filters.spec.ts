/**
 * Component: E2E regression #633 (Title / Author / Narrator filters on Search)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Run with the harness's DEFAULT flags (not --offline-fixtures): RMAB searches the live Audible
 * catalog, as smoke does (public catalog data only). Both tests first share one reachability check
 * (a keyword search through RMAB within 15 s); without the catalog they fail fast with
 * "Audible catalogue unreachable". Matching is Audible's, so only loose facts are asserted
 * (expect.soft; "at least 80% and at least one" for filter matches, no exact counts or titles), and
 * every answer is recorded in 633-search-filters/result.json:
 *   1  API: keywords only; an author filter narrowing a common-word search; a narrator filter alone;
 *      a title filter alone (share recorded); keywords plus an author filter; nothing to search for
 *      (incl. blank q) → 400; a filter over 200 characters → 400.
 *   2  UI: "Filters" collapsed by default, opened with its button; an author filter narrows the
 *      keyword results; collapsed, the toggle names the filter; Clear filters brings the keyword
 *      results back; zero results with a filter offer Clear filters, which brings results back; with
 *      a narrator filter, Load more asks for page 2 with the filter kept; 375 dark open and collapsed
 *      (toggle ≥ 40 px); Title "Dune" alone. PNG shots: 1280-light-collapsed, -open-empty,
 *      -author-filter, -collapsed-active, -zero-results, -title-alone; 375-dark-open-filter,
 *      -collapsed-active.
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
/** Loose live check: at least one item, and at least 80% of them hold the filter text */
const mostHold = (values: (string | undefined)[], part: string, what: string) => {
  const held = values.filter((v) => has(v, part)).length;
  expect.soft(values.length, `${what}: at least one result`).toBeGreaterThan(0);
  expect.soft(held, `${what}: at least 80% hold "${part}" (${held}/${values.length})`).toBeGreaterThanOrEqual(Math.ceil(values.length * 0.8));
  return held;
};

const UNREACHABLE = 'Audible catalogue unreachable';
let reachable: Promise<boolean> | undefined;
/** One shared check: a keyword search through RMAB gives results within 15 s (RMAB answers an empty page when Audible fails) */
async function requireCatalog() {
  reachable ??= (async () => {
    const rmab = await Rmab.loginAdmin();
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15_000));
    const search = rmab.get<SearchBody>(`/api/audiobooks/search?q=${KEYWORDS}&page=1`).then((b) => b.results.length > 0, () => false);
    return Promise.race([search, timeout]);
  })();
  if (!(await reachable)) throw new Error(UNREACHABLE);
}
const summarize = (body: SearchBody) => ({
  count: body.results.length,
  hasMore: body.hasMore,
  books: body.results.map((b) => ({ asin: b.asin, title: b.title, author: b.author, narrator: b.narrator })),
});
/** Settled shot: pointer off the controls, finite CSS transitions done (the chevron turns), covers in view loaded */
const shot = async (page: Page, name: string) => {
  await page.mouse.move(1, 150);
  await page.evaluate(async () => {
    const finite = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
    const inView = Array.from(document.images).filter((img) => {
      const r = img.getBoundingClientRect();
      return !img.complete && r.bottom > 0 && r.top < window.innerHeight;
    });
    await Promise.all(inView.map((img) => new Promise((done) => {
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
      setTimeout(done, 5_000);
    })));
  });
  await page.screenshot({ path: evidencePath(DIR, `${name}.png`), type: 'png', fullPage: false });
};
const searchParam = (url: string, name: string) => new URL(url).searchParams.get(name);
const isSearch = (url: string) => new URL(url).pathname === '/api/audiobooks/search';
const FILTER_TOGGLE = 'button[aria-controls="search-filter-panel"]';

test('catalog answers for keywords, each filter alone and filters with keywords', async () => {
  await requireCatalog();
  const rmab = await Rmab.loginAdmin();
  const search = (qs: string) => rmab.get<SearchBody>(`/api/audiobooks/search?${qs}`);

  const keywords = await search(`q=${KEYWORDS}&page=1`);
  result.keywordsOnly = { q: KEYWORDS, ...summarize(keywords) };
  expect.soft(keywords.results.length, 'keywords alone find books').toBeGreaterThan(0);

  const narrowed = await search(`q=${KEYWORDS}&author=${encodeURIComponent(AUTHOR)}&page=1`);
  const narrowedOff = narrowed.results.filter((b) => !has(b.author, AUTHOR));
  result.authorNarrowsKeywords = { q: KEYWORDS, author: AUTHOR, ...summarize(narrowed), authorsWithoutFilterText: narrowedOff.length };
  expect.soft(narrowed.results.length, 'author filter still finds books').toBeGreaterThan(0);
  mostHold(narrowed.results.map((b) => b.author), AUTHOR, 'author filter with keywords');
  expect.soft(narrowed.results.length, 'author filter gives fewer results than keywords alone').toBeLessThan(keywords.results.length);

  const narrator = await search(`narrator=${encodeURIComponent(NARRATOR)}&page=1`);
  const narratorOff = narrator.results.filter((b) => !has(b.narrator, 'Porter'));
  result.narratorAlone = { narrator: NARRATOR, ...summarize(narrator), narratorsWithoutFilterText: narratorOff.length };
  expect.soft(narrator.results.length, 'narrator filter alone finds books').toBeGreaterThan(0);
  mostHold(narrator.results.map((b) => b.narrator), 'Porter', 'narrator filter alone');

  const title = await search(`title=${TITLE}&page=1`);
  const titleHits = title.results.filter((b) => has(b.title, TITLE)).length;
  result.titleAlone = {
    title: TITLE,
    ...summarize(title),
    titlesHoldingFilterText: titleHits,
    withoutAuthor: title.results.filter((b) => !b.author).length,
    note: 'with no keywords RMAB also sends the title as keywords; the share of titles holding the text is recorded, not asserted',
  };
  expect.soft(title.results.length, 'title filter alone finds books').toBeGreaterThan(0);

  const both = await search(`q=dune&author=${encodeURIComponent('Frank Herbert')}&page=1`);
  const duneOnly = await search('q=dune&page=1');
  const bothOff = both.results.filter((b) => !has(b.author, 'Herbert'));
  result.filtersWithKeywords = { q: 'dune', author: 'Frank Herbert', ...summarize(both), keywordsOnlyCount: duneOnly.results.length, authorsWithoutFilterText: bothOff.length };
  expect.soft(both.results.length, 'keywords plus author find books').toBeGreaterThan(0);
  mostHold(both.results.map((b) => b.author), 'Herbert', 'keywords plus author');
  expect.soft(both.results.length, 'adding the author filter does not add results').toBeLessThanOrEqual(duneOnly.results.length);

  const refused = await Promise.all(['', 'q=&author=%20&narrator=', 'q=%20'].map(async (qs) => ({ qs, status: (await rmab.raw('GET', `/api/audiobooks/search?${qs}`)).status })));
  result.nothingToSearch = refused;
  for (const r of refused) expect.soft(r.status, `nothing to search for (${r.qs || 'no params'})`).toBe(400);

  const tooLong = await rmab.raw('GET', `/api/audiobooks/search?q=${KEYWORDS}&author=${'a'.repeat(201)}`);
  const tooLongBody = (await tooLong.json()) as { message?: string };
  result.filterTooLong = { status: tooLong.status, message: tooLongBody.message };
  expect.soft(tooLong.status, 'a filter over 200 characters is refused').toBe(400);
  expect.soft(tooLongBody.message, 'with a plain message').toContain('200 characters');
});

test('Search page: Filters disclosure, author filter, Clear filters, page 2 keeps a narrator filter', async ({ page }) => {
  await requireCatalog();
  const searchUrls: string[] = [];
  page.on('request', (r) => {
    if (isSearch(r.url())) searchUrls.push(r.url());
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await loginAdminUi(page);
  await page.goto('/search');

  const toggle = page.locator(FILTER_TOGGLE);
  const title = page.locator('#search-filter-title');
  const author = page.locator('#search-filter-author');
  const narrator = page.locator('#search-filter-narrator');
  const box = page.getByPlaceholder('Search by title, author, or narrator...');
  const cards = page.locator(CARDS);

  await test.step('collapsed by default, opened with its button', async () => {
    await expect(page.getByRole('button', { name: 'Filters', exact: true })).toHaveAttribute('aria-expanded', 'false');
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
    mostHold(shownAuthors, AUTHOR, 'UI author filter');
    await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, '1280-light-author-filter');
  });

  await test.step('collapsed with the author filter set, the toggle names it', async () => {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('button', { name: `Filters, 1 active: author ${AUTHOR}`, exact: true })).toBeVisible();
    await expect(toggle).toHaveText(`Filters · author "${AUTHOR}"`);
    await expect(author).toBeHidden();
    await shot(page, '1280-light-collapsed-active');
    await toggle.click();
    await expect(author).toBeVisible();
  });

  await test.step('Clear filters brings the keyword results back', async () => {
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(author).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
    await expect.poll(() => cards.count(), { timeout: 30_000 }).toBe(keywordCount);
    result.uiClear = { cardsAfterClear: await cards.count(), keywordCards: keywordCount };
  });

  await test.step('zero results with a filter: the empty state offers Clear filters, which brings results back', async () => {
    const none = 'Qzxv Nonesuchwriter';
    const empty = page.waitForResponse((r) => isSearch(r.url()) && searchParam(r.url(), 'author') === none);
    await author.fill(none);
    const body = (await (await empty).json()) as SearchBody;
    result.uiZeroResults = { author: none, results: body.results.length };
    await expect(page.getByText(`No results found for "${KEYWORDS}", author "${none}"`)).toBeVisible({ timeout: 30_000 });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const emptyClear = page.getByRole('button', { name: 'Clear filters' });
    await expect(emptyClear).toHaveCount(1);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, '1280-light-zero-results');
    await emptyClear.click();
    await expect.poll(() => cards.count(), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeVisible();
    result.uiZeroResults = { ...(result.uiZeroResults as object), cardsAfterClear: await cards.count() };
    await toggle.click();
    await expect(author).toHaveValue('');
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
    await toggle.click();
    const named = page.getByRole('button', { name: `Filters, 1 active: narrator ${NARRATOR}`, exact: true });
    await expect(named).toBeVisible();
    const collapsedHeight = (await named.boundingBox())?.height ?? 0;
    result.collapsedToggleHeight375 = collapsedHeight;
    expect.soft(collapsedHeight, 'collapsed toggle at least 40 px tall on a phone').toBeGreaterThanOrEqual(40);
    await shot(page, '375-dark-collapsed-active');
    await toggle.click();
  });

  await test.step('Title "Dune" alone', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'light' });
    await narrator.fill('');
    const titled = page.waitForResponse((r) => isSearch(r.url()) && searchParam(r.url(), 'title') === TITLE && searchParam(r.url(), 'page') === '1');
    await title.fill(TITLE);
    const res = await titled;
    const body = (await res.json()) as SearchBody;
    await expect(cards.first()).toBeVisible({ timeout: 60_000 });
    result.uiTitleAlone = {
      url: new URL(res.url()).search,
      count: body.results.length,
      titlesHoldingFilterText: body.results.filter((b) => has(b.title, TITLE)).length,
      withoutAuthor: body.results.filter((b) => !b.author).length,
    };
    expect.soft(searchParam(res.url(), 'q'), 'title alone sends no q').toBeNull();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, '1280-light-title-alone');
  });

  result.searchRequests = searchUrls.map((u) => new URL(u).search);
});

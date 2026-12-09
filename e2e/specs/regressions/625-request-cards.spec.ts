/**
 * Component: E2E regression #625 (restyled My Requests cards and dashboard approval cards)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Fakes only, no flags (no metadata calls: every row is seeded in the database; covers are generated and
 * served to the browser by a route on m.media-amazon.com). Names, titles and ASINs are made up.
 * 1. The Explicit mark setting on; a local reader (30-character username) with 16 requests in every
 *    state: pending, awaiting_search (marked Explicit: the locked mark), awaiting_approval x3 (one marked,
 *    one ebook, one without cover, year, series or ASIN), searching 0%, downloading 0% and 45%,
 *    processing 100 and 50, downloaded, available, awaiting_release with a date, failed with an error,
 *    warn, denied. Credits: a role credit, "Jr.", "Last, First" names ("Smith, John", "Le Guin, Ursula K.");
 *    10 narrators; an ebook whose audiobook record has a narrator; series parts "1", "1.5" and "Book 1".
 * 2. FULL-PAGE shots of My Requests, Profile and the admin dashboard at 1280 and 375, light and dark,
 *    square and 2:3 covers; the approval section alone as well.
 * 3. Checks: status labels at every width (own row under the title at 375, beside it at 1280), the
 *    series part ("Book 1.5", never "Book Book 1"), the credits line and its chevron (collapsed and
 *    expanded shots at 375, reached with Tab), "Last, First" as stored, no sideways scroll at 375, the
 *    approval card pills and no details button without an ASIN. Measured: the chevron sits at the same x
 *    on every card that has one; no credits line is cut on a card without one; " and N more" is fully
 *    visible at 375; the requester's name is whole on the approval card; no "Narrated by" on the ebook.
 * Leaves the stack as found: the seeded rows and the reader are removed; schedules, the Explicit setting
 * and registration back to the values read at the start.
 * Values read first, then expect.soft; exec bridge required.
 */

import { randomUUID } from 'node:crypto';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { evidencePath, execBridgeAvailable, EXEC_BRIDGE_SKIP, Rmab, writeEvidence } from '../../lib/harness';
import { psql, sqlStr } from './242-helpers';
import { generatedCover, waitStartupSettled } from './284-helpers';
import { registerSession, type UserSession } from './542-helpers';
import { setExplicitMark } from './542-setting-leg';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);

const DIR = '625-request-cards';
const RUN = Date.now().toString(36).slice(-5);
const LONG_NAME = `reader-${RUN}-with-a-long-name`.padEnd(30, 'x').slice(0, 30);
const NARRATORS = ['Ola Brandt', 'Ben Ortiz', 'Lena Park', 'Sam Okafor', 'Rita Bloom', 'Dev Anand Rao', 'Jo March', 'Eli Stone', 'Nia Cole', 'Tess Avery'];
const CREDITS = 'Mara Quill, Henry Vale, Jr., Ruggero Leò - translator, Iris Fenwick';
const LONG_TITLE = 'An Unreasonably Long Title About Lighthouses And Their Keepers';
const NOASIN_AUTHORS = 'Max Ferro, Ada Marlow, Cal Webb, Ruggero Leò - translator';
/** A card title and the label its status pill must show at every width */
const STATUS_LABELS: [string, string][] = [
  ['Harbor of Glass', 'Pending Approval'], [LONG_TITLE, 'Downloading'], ['Northbound', 'Initializing...'],
  ['Broken Compass', 'Failed'], ['Grey Orchard', 'Request Denied'], ['Tomorrow Gardens', 'Awaiting Release'], ['Static Bloom', 'Warning'],
];
const COLORS = ['#7c3aed', '#0e7490', '#b45309', '#be123c', '#15803d', '#1d4ed8', '#a21caf', '#4d7c0f'];

interface Seed {
  title: string; author: string; narrator?: string; year?: number; series?: string; part?: string;
  status: string; progress?: number; type?: 'audiobook' | 'ebook'; error?: string; release?: string;
  explicit?: boolean; noAsin?: boolean; completed?: boolean;
}

const DESC = 'A made-up summary for the card test. It runs long enough to wrap onto a second and a third line on wider screens, so the clamp shows.';
const SEEDS: Seed[] = [
  { title: 'The Lantern Keeper', author: 'Ada Marlow', narrator: 'Ben Ortiz', year: 2019, series: 'Lantern Cycle', part: '1', status: 'pending' },
  { title: 'Salt and Starlight', author: CREDITS, narrator: 'Lena Park', year: 2022, series: 'Starlight', part: '1.5', status: 'awaiting_search', explicit: true },
  { title: 'Harbor of Glass', author: 'Tomas Reyes', narrator: 'Lena Park', year: 2021, series: 'Glass Harbor', part: 'Book 1', status: 'awaiting_approval', explicit: true },
  { title: 'Quiet Engines', author: 'Smith, John', narrator: 'Ola Brandt', year: 2020, status: 'searching', progress: 0 },
  { title: 'Northbound', author: 'Kira Holt', narrator: NARRATORS.join(', '), year: 2018, series: 'Compass', part: '2', status: 'downloading', progress: 0 },
  { title: LONG_TITLE, author: 'Pia Lund', narrator: 'Eli Stone', year: 2017, status: 'downloading', progress: 45 },
  { title: 'Ember Road', author: 'Cal Webb', narrator: 'Nia Cole', year: 2016, status: 'processing', progress: 100 },
  { title: 'Copper Moth', author: 'June Ashby', narrator: 'Tess Avery', year: 2015, status: 'processing', progress: 50 },
  { title: 'Fieldnotes', author: 'Omar Haddad', narrator: 'Jo March', year: 2014, status: 'downloaded', progress: 100 },
  { title: 'Small Hours', author: 'Wren Calloway', narrator: 'Sam Okafor', year: 2013, status: 'available', progress: 100, completed: true },
  { title: 'Tomorrow Gardens', author: 'Ivy Moreau', narrator: 'Rita Bloom', year: 2027, status: 'awaiting_release', release: '2027-03-15' },
  { title: 'Broken Compass', author: 'Rhea Stone', narrator: 'Dev Anand Rao', year: 2012, status: 'failed', error: 'No release matched the size limits set for this book.' },
  { title: 'Static Bloom', author: 'Le Guin, Ursula K.', year: 2011, status: 'warn' },
  { title: 'Grey Orchard', author: 'Lila Kent', year: 2010, status: 'denied' },
  { title: 'Paper Tides', author: 'Ezra Lowe', narrator: 'Ben Ortiz', year: 2023, status: 'awaiting_approval', type: 'ebook' },
  { title: 'Untitled Draft', author: NOASIN_AUTHORS, status: 'awaiting_approval', noAsin: true },
];
const asinOf = (i: number) => `B0Q${RUN.toUpperCase()}${String(i).padStart(2, '0')}`;
const coverUrl = (asin: string) => `https://m.media-amazon.com/images/I/${asin}._SL500_.jpg`;

/** One audiobook row and one request each, newest first in seed order. */
function seed(userId: string): string[] {
  const bookIds: string[] = [];
  const rows = SEEDS.map((s, i) => {
    const bookId = randomUUID();
    bookIds.push(bookId);
    const asin = s.noAsin ? null : asinOf(i);
    const book = `insert into audiobooks (id, audible_asin, title, author, narrator, year, series, series_part, description, cover_art_url, status, created_at, updated_at)
      values (${sqlStr(bookId)}, ${asin ? sqlStr(asin) : 'null'}, ${sqlStr(s.title)}, ${sqlStr(s.author)}, ${s.narrator ? sqlStr(s.narrator) : 'null'},
      ${s.year ?? 'null'}, ${s.series ? sqlStr(s.series) : 'null'}, ${s.part ? sqlStr(s.part) : 'null'}, ${s.noAsin ? 'null' : sqlStr(DESC)},
      ${asin ? sqlStr(coverUrl(asin)) : 'null'}, 'requested', now(), now());`;
    const at = `now() - interval '${(i + 1) * 3} minutes'`;
    const request = `insert into requests (id, user_id, audiobook_id, type, status, progress, error_message, release_date, "explicit", created_at, updated_at, completed_at)
      values (${sqlStr(randomUUID())}, ${sqlStr(userId)}, ${sqlStr(bookId)}, ${sqlStr(s.type ?? 'audiobook')}, ${sqlStr(s.status)}, ${s.progress ?? 0},
      ${s.error ? sqlStr(s.error) : 'null'}, ${s.release ? sqlStr(s.release) : 'null'}, ${s.explicit ? 'true' : 'false'}, ${at}, ${at}, ${s.completed ? 'now()' : 'null'});`;
    return `${book}\n${request}`;
  });
  psql(`begin;\n${rows.join('\n')}\ncommit;`);
  return bookIds;
}

async function context(browser: Browser, storage: UserSession['storage'] | string, width: number, dark: boolean, square: boolean, covers: Map<string, Buffer>) {
  const ctx = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, viewport: { width, height: 900 }, colorScheme: dark ? 'dark' : 'light', storageState: storage });
  await ctx.addInitScript((sq) => localStorage.setItem('preferences', JSON.stringify({ cardSize: 5, squareCovers: sq, hideAvailable: false })), square);
  await ctx.route('https://m.media-amazon.com/**', (route) => {
    const asin = new URL(route.request().url()).pathname.split('/').pop()!.split('.')[0];
    const body = covers.get(asin);
    return body ? route.fulfill({ status: 200, contentType: 'image/jpeg', body }) : route.fulfill({ status: 404, body: '' });
  });
  return { ctx, page: await ctx.newPage() };
}

/** Full-page JPEG once images have loaded and transitions ended (the spinners loop forever). */
async function fullShot(page: Page, name: string) {
  // From the top, or the sticky nav lands mid-page in the full-page image
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => Array.from(document.images).every((i) => i.complete)
    && document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
  await page.waitForTimeout(400);
  await page.screenshot({ path: evidencePath(DIR, `${name}.jpg`), type: 'jpeg', quality: 72, fullPage: true });
}

const cardOf = (page: Page, title: string) =>
  page.getByRole('heading', { name: title, exact: true }).locator('xpath=ancestor::div[contains(@class,"shadow-md")][1]');
const approvalCardOf = (page: Page, title: string) =>
  page.getByRole('heading', { name: title, exact: true }).locator('xpath=ancestor::div[contains(@class,"border-amber-200")][1]');

/** In-page layout checks on My Requests: chevron columns, cut lines without a chevron, the count's visibility. */
async function measureCards(page: Page) {
  return page.evaluate(() => {
    const cut = (el: Element) => el.scrollWidth > el.clientWidth + 1;
    const cards = Array.from(document.querySelectorAll('h3')).map((h) => h.closest('div.shadow-md')).filter((c): c is HTMLElement => !!c);
    const chevronRight: number[] = [];
    const cutWithoutChevron: string[] = [];
    const countHidden: string[] = [];
    for (const card of cards) {
      const title = card.querySelector('h3')?.textContent ?? '';
      const chevron = card.querySelector('button[aria-label$="full credits"]');
      if (chevron) chevronRight.push(Math.round(chevron.getBoundingClientRect().right));
      const lines = card.querySelectorAll('[data-testid="request-book-authors"], [data-testid="request-book-details"]');
      for (const line of Array.from(lines)) {
        const parts = [line, ...Array.from(line.querySelectorAll('span'))];
        if (!chevron && parts.some(cut)) cutWithoutChevron.push(title);
        for (const span of Array.from(line.querySelectorAll('span'))) {
          if (!/^ and \d+ more$/.test(span.textContent ?? '')) continue;
          const r = span.getBoundingClientRect();
          const box = line.getBoundingClientRect();
          if (cut(span) || r.right > box.right + 0.5 || r.left < box.left - 0.5) countHidden.push(title);
        }
      }
    }
    return { chevronRight: Array.from(new Set(chevronRight)), chevrons: chevronRight.length, cutWithoutChevron, countHidden };
  });
}

/** Whether the requester's name on an approval card is shown whole (no clipped box, no ellipsis). */
async function requesterWhole(page: Page, title: string, name: string) {
  const line = approvalCardOf(page, title).getByTestId('approval-requester');
  return line.evaluate((el, n) => {
    const nameEl = el.querySelector('[data-testid="approval-requester-name"]');
    const clipped = [el, ...Array.from(el.querySelectorAll('*'))].some((x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflow !== 'visible');
    const ellipsis = Array.from(el.querySelectorAll('*')).some((x) => getComputedStyle(x).textOverflow === 'ellipsis');
    return nameEl?.textContent === n && !clipped && !ellipsis;
  }, name);
}

/** Whether the status pill sits on its own row under the title (below sm) or beside it (from sm). */
async function pillPlacement(page: Page, title: string, label: string) {
  const card = cardOf(page, title);
  const heading = await card.getByRole('heading', { name: title, exact: true }).boundingBox();
  const pill = await card.getByText(label, { exact: true }).first().boundingBox();
  if (!heading || !pill) return 'missing';
  return pill.y >= heading.y + heading.height - 1 ? 'below' : 'beside';
}

test('625: request cards and approval cards, every state, both widths, both themes, both cover shapes', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const admin = await Rmab.loginAdmin();
  // Values read first, so cleanup puts them back as found
  const start = await admin.get<{ registration: { enabled: boolean; requireAdminApproval: boolean }; audiobookshelf: { explicitMarkEnabled?: boolean } }>('/api/admin/settings');
  const { jobs } = await admin.get<{ jobs: { id: string; enabled: boolean }[] }>('/api/admin/jobs');
  const disabledJobs = jobs.filter((j) => j.enabled).map((j) => j.id);
  const found: Record<string, unknown> = { run: RUN, username: LONG_NAME };
  let bookIds: string[] = [];
  let reader: UserSession | undefined;

  try {
    // Every schedule off so no job moves a seeded request while the shots run
    for (const id of disabledJobs) expect((await admin.raw('PUT', `/api/admin/jobs/${id}`, { enabled: false })).status).toBe(200);
    await waitStartupSettled();
    await setExplicitMark(admin, true);
    expect((await admin.raw('PUT', '/api/admin/settings/registration', { enabled: true, requireAdminApproval: false })).status).toBe(200);
    reader = await registerSession(admin, `rd625${RUN}`);
    psql(`update users set plex_username = ${sqlStr(LONG_NAME)} where id = ${sqlStr(reader.id)}`);
    bookIds = seed(reader.id);
    const covers = new Map<string, Buffer>();
    for (const [i, s] of SEEDS.entries()) {
      if (!s.noAsin) covers.set(asinOf(i), await generatedCover(browser, COLORS[i % COLORS.length], s.title[0]));
    }

    for (const square of [true, false]) {
      for (const dark of [false, true]) {
        for (const width of [1280, 375]) {
          const tag = `${width}-${dark ? 'dark' : 'light'}-${square ? 'square' : '2x3'}`;
          const r = await context(browser, reader.storage, width, dark, square, covers);
          await r.page.goto('/requests');
          await expect(r.page.getByRole('heading', { name: 'Untitled Draft', exact: true })).toBeVisible({ timeout: 60_000 });
          if (!square && !dark) {
            found[`pill-${width}`] = await pillPlacement(r.page, 'Harbor of Glass', 'Pending Approval');
            found[`statusLabels-${width}`] = await Promise.all(STATUS_LABELS
              .map(async ([title, label]) => [label, await cardOf(r.page, title).getByText(label, { exact: true }).isVisible()]));
            found[`overflowX-${width}`] = await r.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            found[`cards-${width}`] = await measureCards(r.page);
            found[`ebookNarrated-${width}`] = /Narrated by/.test(await cardOf(r.page, 'Paper Tides').innerText());
          }
          if (width === 1280 && !dark && square) {
            found.harborDetails = await cardOf(r.page, 'Harbor of Glass').getByTestId('request-book-details').innerText({ timeout: 5_000 }).catch(() => null);
            found.saltDetails = await cardOf(r.page, 'Salt and Starlight').getByTestId('request-book-details').innerText({ timeout: 5_000 }).catch(() => null);
            // textContent: a summarized authors line is a flex row, and innerText puts each item on its own line
            found.saltAuthors = await cardOf(r.page, 'Salt and Starlight').getByTestId('request-book-authors').textContent({ timeout: 5_000 }).catch(() => null);
            found.smithAuthors = await cardOf(r.page, 'Quiet Engines').getByTestId('request-book-authors').innerText({ timeout: 5_000 }).catch(() => null);
            found.leGuinAuthors = await cardOf(r.page, 'Static Bloom').getByTestId('request-book-authors').innerText({ timeout: 5_000 }).catch(() => null);
            found.leGuinChevron = await cardOf(r.page, 'Static Bloom').getByRole('button', { name: 'Show full credits' }).count();
            found.northDetails = await cardOf(r.page, 'Northbound').getByTestId('request-book-details').innerText({ timeout: 5_000 }).catch(() => null);
            found.draftDetails = await cardOf(r.page, 'Untitled Draft').getByTestId('request-book-details').count();
            found.activeNote = await cardOf(r.page, LONG_TITLE).getByText('Active', { exact: true }).count();
            found.bookBook = await r.page.getByText(/Book Book/).count();
          }
          await cardOf(r.page, 'Broken Compass').getByRole('button', { name: 'Show error' }).click();
          await fullShot(r.page, `requests-${tag}`);

          await r.page.goto('/profile');
          await expect(r.page.getByRole('heading', { name: /^(The Lantern Keeper|Harbor of Glass|Northbound)$/ }).first()).toBeVisible({ timeout: 60_000 });
          await fullShot(r.page, `profile-${tag}`);
          await r.ctx.close();

          const a = await context(browser, evidencePath('storage-state.json'), width, dark, square, covers);
          await a.page.goto('/admin');
          const section = a.page.getByRole('heading', { name: 'Requests Awaiting Approval' }).locator('xpath=ancestor::div[contains(@class,"mb-8")][1]');
          await expect(approvalCardOf(a.page, 'Untitled Draft')).toBeVisible({ timeout: 60_000 });
          if (!square && !dark) {
            found[`approvalNameWhole-${width}`] = await requesterWhole(a.page, 'Harbor of Glass', LONG_NAME);
            found[`approvalEbookNarrated-${width}`] = /Narrated by/.test(await approvalCardOf(a.page, 'Paper Tides').innerText());
            found[`approvalNoAsinAuthors-${width}`] = await approvalCardOf(a.page, 'Untitled Draft').getByTestId('approval-authors').innerText();
          }
          if (width === 375 && !dark && square) {
            // Centred first, or the sticky header covers the card in the element shot
            for (const [title, shot] of [['Untitled Draft', 'approval-noasin-375'], ['Harbor of Glass', 'approval-longname-375']]) {
              await approvalCardOf(a.page, title).evaluate((el) => el.scrollIntoView({ block: 'center' }));
              await approvalCardOf(a.page, title).screenshot({ path: evidencePath(DIR, `${shot}.jpg`), type: 'jpeg', quality: 85 });
            }
          }
          if (width === 1280 && !dark && square) {
            found.approvalExplicit = await approvalCardOf(a.page, 'Harbor of Glass').getByText('Explicit', { exact: true }).isVisible();
            found.approvalEbook = await approvalCardOf(a.page, 'Paper Tides').getByText('Ebook', { exact: true }).isVisible();
            found.approvalInfoNoAsin = await approvalCardOf(a.page, 'Untitled Draft').getByRole('button', { name: 'View book details' }).count();
            found.approvalInfoAsin = await approvalCardOf(a.page, 'Harbor of Glass').getByRole('button', { name: 'View book details' }).count();
            found.approvalAuthors = await approvalCardOf(a.page, 'Harbor of Glass').getByTestId('approval-authors').textContent({ timeout: 5_000 }).catch(() => null);
            found.approvalRequester = await approvalCardOf(a.page, 'Harbor of Glass').getByTestId('approval-requester').textContent({ timeout: 5_000 }).catch(() => null);
            const info = await approvalCardOf(a.page, 'Harbor of Glass').getByRole('button', { name: 'View book details' }).boundingBox();
            found.approvalInfoSize = info ? [Math.round(info.width), Math.round(info.height)] : null;
          }
          await fullShot(a.page, `admin-${tag}`);
          await section.screenshot({ path: evidencePath(DIR, `approval-${tag}.jpg`), type: 'jpeg', quality: 80 });
          await a.ctx.close();
        }
      }
    }

    // The credits disclosure at 375: collapsed (chevron reached with Tab, ring visible), then expanded
    const r = await context(browser, reader.storage, 375, false, true, covers);
    await r.page.goto('/requests');
    const salt = cardOf(r.page, 'Salt and Starlight');
    await expect(salt).toBeVisible({ timeout: 60_000 });
    const chevron = salt.getByRole('button', { name: 'Show full credits' });
    const hasChevron = (await chevron.count()) > 0; // an older build has none: shots only
    let tabs = 0;
    for (; hasChevron && tabs < 80; tabs++) {
      if (await chevron.evaluate((el) => el === document.activeElement)) break;
      await r.page.keyboard.press('Tab');
    }
    found.chevronTabbed = hasChevron && await chevron.evaluate((el) => el === document.activeElement);
    found.chevronExpandedBefore = hasChevron ? await chevron.getAttribute('aria-expanded') : null;
    await salt.scrollIntoViewIfNeeded();
    await r.page.waitForTimeout(300);
    await salt.screenshot({ path: evidencePath(DIR, 'credits-375-collapsed.jpg'), type: 'jpeg', quality: 85 });
    if (hasChevron) await r.page.keyboard.press('Enter');
    const hide = salt.getByRole('button', { name: 'Hide full credits' });
    found.chevronExpandedAfter = hasChevron ? await hide.getAttribute('aria-expanded') : null;
    found.saltAuthorsExpanded = await salt.getByTestId('request-book-authors').innerText({ timeout: 5_000 }).catch(() => null);
    found.smithChevron = await cardOf(r.page, 'Quiet Engines').getByRole('button', { name: 'Show full credits' }).count();
    await r.page.mouse.move(0, 0);
    await r.page.waitForTimeout(300);
    await salt.screenshot({ path: evidencePath(DIR, 'credits-375-expanded.jpg'), type: 'jpeg', quality: 85 });
    const north = cardOf(r.page, 'Northbound');
    await north.scrollIntoViewIfNeeded();
    await north.screenshot({ path: evidencePath(DIR, 'narrators-375-collapsed.jpg'), type: 'jpeg', quality: 85 });
    if (hasChevron) await north.getByRole('button', { name: 'Show full credits' }).click();
    found.northExpanded = await north.getByTestId('request-book-details').innerText({ timeout: 5_000 }).catch(() => null);
    await r.page.mouse.move(0, 0);
    await r.page.waitForTimeout(300);
    await north.screenshot({ path: evidencePath(DIR, 'narrators-375-expanded.jpg'), type: 'jpeg', quality: 85 });
    await cardOf(r.page, 'Paper Tides').screenshot({ path: evidencePath(DIR, 'ebook-375.jpg'), type: 'jpeg', quality: 85 });
    await r.ctx.close();
  } finally {
    writeEvidence(`${DIR}/found.json`, found);
    if (bookIds.length) {
      psql(`begin; delete from requests where audiobook_id in (${bookIds.map(sqlStr).join(',')});
        delete from audiobooks where id in (${bookIds.map(sqlStr).join(',')}); commit;`);
    }
    if (reader) await admin.raw('DELETE', `/api/admin/users/${reader.id}`);
    await admin.raw('PUT', '/api/admin/settings/registration', start.registration);
    await setExplicitMark(admin, start.audiobookshelf.explicitMarkEnabled === true);
    for (const id of disabledJobs) await admin.raw('PUT', `/api/admin/jobs/${id}`, { enabled: true });
  }

  expect.soft(found['pill-375'], 'below sm the status pill has its own row under the title').toBe('below');
  expect.soft(found['pill-1280'], 'from sm the status pill sits beside the title').toBe('beside');
  for (const width of [1280, 375]) {
    expect.soft(found[`statusLabels-${width}`], `status labels visible at ${width}`).toEqual(STATUS_LABELS.map(([, l]) => [l, true]));
    expect.soft(found[`overflowX-${width}`], `no sideways scroll at ${width}`).toBe(0);
  }
  expect.soft(found.harborDetails, 'a stored "Book 1" prints once').toBe('Narrated by Lena Park · 2021 · Glass Harbor, Book 1');
  expect.soft(found.saltDetails, 'a bare part reads "Book N"').toBe('Narrated by Lena Park · 2022 · Starlight, Book 1.5');
  expect.soft(found.bookBook, 'never "Book Book"').toBe(0);
  expect.soft(found.saltAuthors, 'role credit counted, "Jr." kept with its name').toBe('By Mara Quill, Henry Vale, Jr. and 2 more');
  expect.soft(found.saltAuthorsExpanded, 'expanded: the stored string as it is').toBe(`By ${CREDITS}`);
  expect.soft([found.chevronExpandedBefore, found.chevronExpandedAfter], 'aria-expanded follows the chevron').toEqual(['false', 'true']);
  expect.soft(found.smithAuthors, '"Last, First" shows as stored').toBe('By Smith, John');
  expect.soft(found.smithChevron, 'nothing hidden, no chevron').toBe(0);
  expect.soft(found.leGuinAuthors, 'two parts show as stored (one "Last, First" name)').toBe('By Le Guin, Ursula K.');
  expect.soft(found.leGuinChevron, 'two parts: nothing hidden, no chevron').toBe(0);
  expect.soft(found.chevronTabbed, 'the chevron is reached with Tab').toBe(true);
  for (const width of [1280, 375]) {
    const cards = found[`cards-${width}`] as { chevronRight: number[]; chevrons: number; cutWithoutChevron: string[]; countHidden: string[] } | undefined;
    expect.soft(cards?.chevrons, `chevrons on the cards that summarize at ${width}`).toBe(3);
    expect.soft(cards?.chevronRight.length, `one chevron column (same x on every card) at ${width}`).toBe(1);
    expect.soft(cards?.cutWithoutChevron, `no credits line cut on a card without a chevron at ${width}`).toEqual([]);
    expect.soft(cards?.countHidden, `" and N more" fully visible at ${width}`).toEqual([]);
    expect.soft(found[`ebookNarrated-${width}`], `no "Narrated by" on the ebook card at ${width}`).toBe(false);
    expect.soft(found[`approvalEbookNarrated-${width}`], `no "Narrated by" on the ebook approval card at ${width}`).toBe(false);
    expect.soft(found[`approvalNameWhole-${width}`], `the requester's name is whole on the approval card at ${width}`).toBe(true);
    expect.soft(found[`approvalNoAsinAuthors-${width}`], `no ASIN: the stored authors in full at ${width}`).toBe(NOASIN_AUTHORS);
  }
  expect.soft(found.northDetails, '10 narrators summarized').toBe('Narrated by Ola Brandt, Ben Ortiz and 8 more · 2018 · Compass, Book 2');
  expect.soft(found.northExpanded, 'expanded: every narrator as stored').toBe(`Narrated by ${NARRATORS.join(', ')} · 2018 · Compass, Book 2`);
  expect.soft(found.draftDetails, 'no narrator, year or series: no details line').toBe(0);
  expect.soft(found.activeNote, 'no "Active" note beside a progress bar').toBe(0);
  expect.soft(found.approvalExplicit, 'approval card: Explicit pill with the setting on').toBe(true);
  expect.soft(found.approvalEbook, 'approval card: Ebook pill').toBe(true);
  expect.soft([found.approvalInfoAsin, found.approvalInfoNoAsin], 'details button only with an ASIN').toEqual([1, 0]);
  expect.soft(found.approvalInfoSize, 'details button stays 28 px').toEqual([28, 28]);
  expect.soft(found.approvalAuthors, 'approval card: authors · year').toBe('Tomas Reyes · 2021');
  expect.soft(String(found.approvalRequester), 'approval card: requester · time on one line').toMatch(new RegExp(`^${LONG_NAME}\\s*·\\s*.+ago$`));
});

/**
 * Component: E2E helpers for the #624 access request spec (library book K, users, cards, footprint)
 * Documentation: documentation/testing/e2e-harness.md
 */

import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { Abs, env, evidencePath, fakeArr, Rmab, urls, waitFor, type Book, type Recorded } from '../../lib/harness';
import { psql, sqlStr } from './242-helpers';
import { absItemFor, importGenerated, itemTags, requestStatus, runJob, waitSettled } from './232-tag-helpers';
import { contextFor, viewer, type Viewer } from './177-library-page-helpers';
import { setExplicitMark } from './542-setting-leg';

export const POPULAR = '__popular__';

export interface User { v: Viewer; rmab: Rmab; name: string }

/** A local user added by the admin, with its auto-approve set. */
export async function user(admin: Rmab, name: string, autoApproveRequests: boolean): Promise<User> {
  const v = await viewer(admin, name);
  const set = await admin.raw('PUT', `/api/admin/users/${v.id}`, { role: 'user', autoApproveRequests });
  expect(set.status, `${name} autoApprove ${autoApproveRequests}`).toBe(200);
  return { v, rmab: new Rmab(v.accessToken), name };
}

/**
 * Book K in the library: alice's request (nothing found), a manual import of generated audio, the ABS
 * item given K's ASIN (as a matched item carries it), then the recently-added check → available.
 * K is also seeded first in Popular so the home page shows its card.
 */
export async function deliverK(admin: Rmab, abs: Abs, alice: User, k: Book) {
  const requestId = (await alice.rmab.requestBook(k)).request.id;
  await waitSettled(requestId);
  const item = await absItemFor(abs, await importGenerated(admin, requestId, 'k624'));
  await abs.req('PATCH', `/api/items/${item.id}/media`, { metadata: { asin: k.asin } });
  const job = await runJob(admin, 'plex_recently_added_check');
  await waitFor('K available', async () => requestStatus(requestId) === 'available', { timeoutMs: 120_000, intervalMs: 2_000 });
  psql(`insert into audible_cache (id, asin, title, author, narrator, description, genres, last_synced_at, created_at, updated_at)
        values (gen_random_uuid(), ${sqlStr(k.asin)}, ${sqlStr(k.title)}, ${sqlStr(k.author)}, ${sqlStr(k.narrator)}, 'Generated test book.', '[]'::jsonb, now(), now(), now())
        on conflict (asin) do nothing`);
  psql(`insert into audible_cache_categories (id, asin, category_id, rank, last_synced_at, created_at)
        values (gen_random_uuid(), ${sqlStr(k.asin)}, ${sqlStr(POPULAR)}, -1000, now(), now()) on conflict (asin, category_id) do update set rank = -1000`);
  const plex = psql(`select concat_ws('|', plex_guid, coalesce(asin, '')) from plex_library where plex_guid = ${sqlStr(item.id)}`);
  return { requestId, itemId: item.id, job, plex, folder: psql(`select coalesce(a.file_path, '') from requests r join audiobooks a on a.id = r.audiobook_id where r.id = ${sqlStr(requestId)}`) };
}

/** K's entry in GET /api/audiobooks/popular as this user sees it (the matcher's JSON). */
export async function popularEntry(rmab: Rmab, asin: string): Promise<Record<string, unknown> | null> {
  const body = await rmab.get<{ audiobooks: Record<string, unknown>[] }>('/api/audiobooks/popular?page=1&limit=20');
  return body.audiobooks.find((b) => b.asin === asin) ?? null;
}

/** POST /api/requests for K: status and body. */
export async function ask(rmab: Rmab, k: Book) {
  const res = await rmab.raw('POST', '/api/requests', { audiobook: { asin: k.asin, title: k.title, author: k.author, narrator: k.narrator } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export const accessRow = (userId: string, asin: string) => psql(
  `select concat_ws('|', r.id, r.status, r.access_request, coalesce(r.approval_bypassed_by, '')) from requests r join audiobooks a on a.id = r.audiobook_id
   where r.user_id = ${sqlStr(userId)} and a.audible_asin = ${sqlStr(asin)} and r.deleted_at is null order by r.created_at desc limit 1`);

export function parseRow(row: string) {
  const [id, status, access, bypass] = row.split('|');
  return { id, status, accessRequest: access === 't', bypass };
}

/** Search, download and import (organize_files) job rows of these requests (any status). */
export const jobRows = (ids: string[]) => ids.length === 0 ? '0' : psql(
  `select count(*) from jobs where request_id in (${ids.map(sqlStr).join(', ')}) and type in ('search_indexers', 'download_torrent', 'monitor_download', 'monitor_direct_download', 'organize_files')`);

export const historyRows = (audiobookAsin: string) => psql(
  `select count(*) from download_history d join requests r on r.id = d.request_id join audiobooks a on a.id = r.audiobook_id where a.audible_asin = ${sqlStr(audiobookAsin)}`);

/** Wait (up to 90 s) for the job queue to go quiet: no job row pending or active for 6 s. Recorded, not asserted. */
export async function settleQueue(): Promise<{ settled: boolean; busy: string }> {
  const busyRows = () => psql("select string_agg(type || ':' || status, ',') from jobs where status in ('pending', 'active')");
  let quietSince = 0;
  const settled = await waitFor('job queue settled', async () => {
    if (busyRows()) { quietSince = 0; return null; }
    if (!quietSince) quietSince = Date.now();
    return Date.now() - quietSince >= 6_000 ? true : null;
  }, { timeoutMs: 90_000, intervalMs: 1_000 }).catch(() => false);
  return { settled, busy: busyRows() };
}

/** Fake Prowlarr searches and download client adds since `seq`. */
export async function footprint(since: number) {
  const recs: Recorded[] = await fakeArr.requests(since);
  return {
    searches: recs.filter((r) => r.service === 'prowlarr' && r.path === '/api/v1/search').map((r) => r.query.query ?? JSON.stringify(r.query)),
    adds: recs.filter((r) => (r.added?.length ?? 0) > 0).map((r) => ({ service: r.service, added: r.added })),
  };
}

export const lastSeq = async () => Math.max(0, ...(await fakeArr.requests()).map((r) => r.seq));

/** A browser page signed in as `u`; K's details come back as replayed metadata (offline RMAB has none). */
export async function pageFor(browser: Browser, u: Viewer, k: Book, width: number, height: number, dark: boolean) {
  const ctx = await contextFor(browser, process.env.E2E_BASE_URL || urls.rmab(), u, dark ? 'dark' : 'light');
  const page = await ctx.newPage();
  await page.setViewportSize({ width, height });
  await page.route((url) => url.pathname === `/api/audiobooks/${k.asin}`, (route) => route.fulfill({
    json: { success: true, audiobook: { asin: k.asin, title: k.title, author: k.author, narrator: k.narrator, description: 'Generated test book.' }, audibleBaseUrl: 'https://www.audible.com' },
  }));
  return { ctx, page };
}

export async function settle(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity)
    && Array.from(document.images).every((i) => i.complete));
  await page.waitForTimeout(300);
}

export async function shot(page: Page, dir: string, name: string) {
  await settle(page);
  await page.screenshot({ path: evidencePath(dir, `${name}.jpg`), type: 'jpeg', quality: 75, fullPage: false });
}

/** K's card on the home page, scrolled into view. */
export async function homeCard(page: Page, k: Book) {
  await page.goto('/');
  const card = page.getByRole('button', { name: `View details for ${k.title} by ${k.author}` }).first();
  await expect(card).toBeVisible({ timeout: 60_000 });
  await card.scrollIntoViewIfNeeded();
  return card;
}

/** The card's tone: emerald anywhere in it (ring, dot, overlay), else the dot's blue or red. */
export async function cardTone(card: Locator): Promise<'emerald' | 'blue' | 'red' | 'none'> {
  if (await card.locator('[class*="emerald"]').count()) return 'emerald';
  if (await card.locator('.bg-blue-400').count()) return 'blue';
  return (await card.locator('.bg-red-400').count()) ? 'red' : 'none';
}

/** K's card on the home page, hovered (the desktop overlay); its overlay text, the overlay element's class, the card's tone. */
export async function hoverCard(page: Page, k: Book) {
  const card = await homeCard(page, k);
  const tone = await cardTone(card);
  await card.hover();
  const overlay = card.locator('div.absolute.inset-x-0.bottom-0 > *').first();
  await expect(overlay).toBeVisible();
  return { card, overlay, tone, text: (await overlay.innerText()).trim(), className: (await overlay.getAttribute('class'))?.replace(/\s+/g, ' ').trim() ?? '' };
}

/**
 * Open K's details modal from its card; the main action's text, disabled state and class, and (once the
 * download status answered) how many "In Your Library" badges and "Download files" links the window shows.
 */
export async function openModal(page: Page, k: Book) {
  const card = await homeCard(page, k);
  const downloadStatus = page.waitForResponse((r) => r.url().includes(`/api/audiobooks/${k.asin}/download-status`), { timeout: 30_000 }).catch(() => null);
  // The title, not the card's centre: on a hover-capable browser the centre can be the overlay's Request
  await card.getByRole('heading', { name: k.title }).click();
  const bar = page.locator('div.sticky.bottom-0').last();
  const main = bar.locator('div.flex-1 > button').first();
  await expect(main).toBeVisible({ timeout: 30_000 });
  const answered = (await downloadStatus) !== null;
  await page.waitForTimeout(500);
  const sheet = page.locator('div.overflow-y-auto.overscroll-contain').last();
  return {
    main, text: (await main.innerText()).trim(), disabled: await main.isDisabled(), className: (await main.getAttribute('class'))?.replace(/\s+/g, ' ').trim() ?? '',
    badge: await sheet.locator('span', { hasText: /^In Your Library$/ }).count(), download: answered ? await sheet.getByText('Download files', { exact: true }).count() : -1,
  };
}

/** The open row's Actions menu: the items it offers (then closed again). */
export async function rowMenu(page: Page, row: Locator) {
  await row.getByTitle('Actions').click();
  const menu = page.getByRole('menu').first();
  await expect(menu).toBeVisible();
  return { menu, items: (await menu.locator('button').allInnerTexts()).map((t) => t.trim()).filter(Boolean) };
}

/**
 * Row menus in the admin requests table (1280 light, shots) with the Explicit mark setting on, which
 * adds Mark explicit to an ordinary audiobook request: k's granted access request owned by
 * `owners.granted` and k's ordinary available request owned by `owners.ordinary`. The setting is put
 * back as it was. `flag` is the page's own providers answer, so the menus were read after it arrived.
 */
export async function grantedRowMenus(browser: Browser, admin: Rmab, k: Book, owners: { granted: string; ordinary: string }, dir: string) {
  const wasOn = (await admin.get<{ audiobookshelf: { explicitMarkEnabled?: boolean } }>('/api/admin/settings')).audiobookshelf.explicitMarkEnabled === true;
  await setExplicitMark(admin, true);
  const out: { flag: unknown; granted: string[]; ordinary: string[] } = { flag: null, granted: [], ordinary: [] };
  try {
    const { ctx, page } = await pageFor(browser, await adminViewer(), k, 1280, 900, false);
    const flag = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/providers', { timeout: 60_000 })
      .then((r) => r.json()).then((b: { explicitMarkEnabled?: unknown }) => b.explicitMarkEnabled).catch((e: Error) => e.message.split('\n')[0]);
    await page.goto('/admin?pageSize=100');
    out.flag = await flag;
    for (const key of ['granted', 'ordinary'] as const) {
      const row = page.locator('tr', { hasText: owners[key] }).filter({ hasText: k.title }).first();
      await expect(row).toBeVisible({ timeout: 30_000 });
      await row.scrollIntoViewIfNeeded();
      out[key] = (await rowMenu(page, row)).items;
      await shot(page, dir, `row-menu-${key}-1280-light`);
      // No Escape, and the toggle reopens it (its mousedown closes the portaled menu, its click opens it): a mousedown outside closes it
      await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
      await expect(page.getByRole('menu')).toHaveCount(0);
    }
    await ctx.close();
  } finally {
    await setExplicitMark(admin, wasOn);
  }
  return out;
}

/** Tags on K's ABS item, `req:` only. */
export async function reqTags(abs: Abs, itemId: string) {
  return (await itemTags(abs, itemId)).tags.filter((t) => t.startsWith('req:'));
}

/** Card (1280 hovered, 375) and modal (1280 light, 375 dark) of k for `who`: texts, classes, tone, badge, Download files (shots). */
export async function cardAndModal(browser: Browser, who: User, k: Book, dir: string, name: string) {
  const out: Record<string, unknown> = {};
  const facts = (m: Awaited<ReturnType<typeof openModal>>) => ({ text: m.text, disabled: m.disabled, className: m.className, badge: m.badge, download: m.download });
  {
    const { ctx, page } = await pageFor(browser, who.v, k, 1280, 900, false);
    const card = await hoverCard(page, k);
    out.card = { text: card.text, className: card.className, tone: card.tone };
    await shot(page, dir, `${name}-card-1280-light`);
    out.modal1280 = facts(await openModal(page, k));
    await shot(page, dir, `${name}-modal-1280-light`);
    await ctx.close();
  }
  {
    const { ctx, page } = await pageFor(browser, who.v, k, 375, 812, true);
    out.card375 = { tone: await cardTone(await homeCard(page, k)) };
    await shot(page, dir, `${name}-card-375-dark`);
    out.modal375 = facts(await openModal(page, k));
    await shot(page, dir, `${name}-modal-375-dark`);
    await ctx.close();
  }
  return out as { card: { text: string; className: string; tone: string }; card375: { tone: string }; modal1280: ModalFacts; modal375: ModalFacts };
}
export type ModalFacts = { text: string; disabled: boolean; className: string; badge: number; download: number };

/** No access yet: main's card tone for the same request state at both widths (request none, requested blue, denied red), no In Your Library badge, no Download files. */
export function expectNoAccessLook(ui: Awaited<ReturnType<typeof cardAndModal>>, state: string) {
  const tone = ({ request: 'none', requested: 'blue', denied: 'red' } as Record<string, string>)[state];
  expect.soft([ui.card.tone, ui.card375.tone], `${state}: card tone`).toEqual([tone, tone]);
  for (const m of [ui.modal1280, ui.modal375]) expect.soft([m.badge, m.download], `${state}: modal badge, Download files`).toEqual([0, 0]);
}

/** How many "Issue Reported" badges k's details window shows `who` at 1280 light and 375 dark (shots `<name>-1280-light`, `<name>-375-dark`). */
export async function issueBadge(browser: Browser, who: User, k: Book, dir: string, name: string): Promise<number[]> {
  const out: number[] = [];
  for (const [w, h, dark, label] of [[1280, 900, false, '1280-light'], [375, 812, true, '375-dark']] as const) {
    const { ctx, page } = await pageFor(browser, who.v, k, w, h, dark);
    await openModal(page, k);
    const sheet = page.locator('div.overflow-y-auto.overscroll-contain').last();
    const badge = sheet.getByText('Issue Reported', { exact: true });
    out.push(await badge.count());
    // The title block, where the badge sits under the author line
    await (out[out.length - 1] ? badge.first() : sheet.locator('h2').first()).scrollIntoViewIfNeeded();
    await shot(page, dir, `${name}-${label}`);
    await ctx.close();
  }
  return out;
}

/** The admin as a browser viewer (the tokens and user the login page stores). */
export async function adminViewer(): Promise<Viewer> {
  const res = await fetch(`${urls.rmab()}/api/auth/admin/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: env('E2E_ADMIN_USER'), password: env('E2E_ADMIN_PASSWORD') }),
  });
  const body = await res.json();
  return { id: body.user?.id ?? '', username: env('E2E_ADMIN_USER'), accessToken: body.accessToken, refreshToken: body.refreshToken, user: body.user };
}

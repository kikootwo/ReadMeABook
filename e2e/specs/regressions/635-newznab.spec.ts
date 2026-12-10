/**
 * Component: E2E regression #635 (a Newznab server in place of Prowlarr, Usenet only)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Run with `--offline-fixtures --overrides abs-fake-metadata` (once more with `--overrides
 * abs-fake-metadata,log-debug` for the key-leak scan at debug level). Exec bridge required (psql, RMAB log).
 * Settings → Indexers is pointed at the fake Newznab server (fake-arr:9595) through the real UI:
 * Test names the server and clears the Prowlarr indexers (the type changed), its one indexer is
 * added and saved. Then: an automatic grab of phm goes t=search and t=get on 9595 only, the link
 * handed to the download client is the one RMAB builds (the feed's key-carrying link on tracker.e2e
 * is never followed), download_history keeps that link and the indexer page apart, the
 * SAB job is named from the release title (no Content-Disposition) and the book becomes available;
 * the RSS job polls without q; an <error> and an HTTP 500 are reported without "Prowlarr"; a pick
 * of a link on another host is refused; a t=get that redirects to the tracker carries no key there.
 * Cleanup restores fake Prowlarr and bootstrap's indexers through the API save (never psql).
 * #661: after a save the server could not confirm, Download Client shows no unsaved change and
 * Indexers keeps Save on (that save is answered in the browser, so nothing is stored). #664: its
 * message, still shown on Download Client, names the Indexers tab.
 * `describe('wizard')`: the setup wizard's Prowlarr step (staged like #581) against both servers.
 */

import { test, expect, type Browser, type Page } from '@playwright/test';
import { ctl, env, evidencePath, execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, keyLeaks, stackLogsSync, waitFor, writeEvidence, Rmab, type Book, type Recorded } from '../../lib/harness';
import { psql, sqlStr } from './242-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.describe.configure({ mode: 'serial' });
test.use({ storageState: evidencePath('storage-state.json') });

const DIR = '635';
const NEWZNAB = 'http://fake-arr:9595';
const PROWLARR = 'http://fake-arr:9696';
const HINT = 'A Newznab server (one indexer, or NZBHydra2) also works here, for Usenet only.';
const ALLOWED = [{ service: 'prowlarr', listener: 9696 }, { service: 'newznab', listener: 9595 }];
const key = () => env('PROWLARR_API_KEY');

let rmab: Rmab;
let saved: { indexers: Record<string, unknown>[]; flagConfigs: unknown[] };
let savedTypeRow = '';
let martianId = '';

const lastSeq = async () => (await fakeArr.requests()).reduce((max, r) => Math.max(max, r.seq), 0);
const since = async (seq: number) => (await fakeArr.requests()).filter((r) => r.seq > seq);
const statusOf = (id: string) => psql(`select coalesce(status,'') from requests where id = ${sqlStr(id)}`);
const configValue = (k: string) => psql(`select coalesce(value,'') from configuration where key = ${sqlStr(k)}`);
const brief = (r: Recorded) => ({ service: r.service, listener: r.listener, host: r.host, path: r.path, query: { ...r.query, apikey: r.query.apikey ? (r.query.apikey === key() ? 'KEY' : 'other') : undefined } as Record<string, string | undefined>, status: r.status });
const usenetRelease = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, protocol: 'usenet', indexerId: 2, title: `{{author}} - {{title}} [M4B] ${id}`, sizeMB: 300, fixture: 'martian-m4b', ...extra });

async function loadDefinition(definition: Record<string, unknown>) {
  const res = await ctl('/scenario', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ definition: { book: 'martian', indexers: [{ id: 2, name: 'E2E Usenet', protocol: 'usenet' }], ...definition } }) });
  expect(res.ok, await res.clone().text()).toBe(true);
}

/** The whole page in one viewport (a full-page capture repeats the sticky header mid-page), then the size back */
async function fullShot(page: Page, name: string) {
  const size = page.viewportSize()!;
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: size.width, height: Math.min(Math.max(height, size.height), 4000) });
  await page.waitForTimeout(300);
  await page.screenshot({ path: evidencePath(DIR, `${name}.jpg`), type: 'jpeg', quality: 75 });
  await page.setViewportSize(size);
}

async function settledIndexersTab(page: Page) {
  await page.goto('/admin/settings?tab=prowlarr');
  await expect(page.getByRole('heading', { name: 'Indexer Configuration' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Configured Indexers \(\d+\)/)).toBeVisible();
  await page.waitForTimeout(800);
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
}

const VIEWS = [{ width: 1280, height: 900, scheme: 'light' as const, tag: '1280-light' }, { width: 375, height: 812, scheme: 'dark' as const, tag: '375-dark' }];
const DETECTED = 'Newznab server detected (Usenet only)';
const TYPE_NOTE = 'The server type changed, so the configured indexers were removed (their IDs belong to the other server). Add indexers again from the list above.';

/** The Indexers tab in its own context (nothing saved), `act` run on it, then one shot */
async function tabShot(browser: Browser, view: (typeof VIEWS)[number], name: string, act: (page: Page) => Promise<void> = async () => {}) {
  const ctx = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, viewport: { width: view.width, height: view.height }, colorScheme: view.scheme, storageState: evidencePath('storage-state.json') });
  try {
    const page = await ctx.newPage();
    await settledIndexersTab(page);
    await expect(page.getByText(HINT)).toHaveCount(1);
    await act(page);
    await page.waitForTimeout(400);
    await fullShot(page, `${name}-${view.tag}`);
  } finally {
    await ctx.close();
  }
}

/** The Indexers tab at 375 dark, in its own context */
const darkShot = (browser: Browser, name: string) => tabShot(browser, VIEWS[1], name.replace(/-375-dark$/, ''));

async function fillNewznab(page: Page) {
  await page.getByPlaceholder('http://localhost:9696').fill(NEWZNAB);
  await page.getByPlaceholder('Enter API key').fill(key());
}

/** Test (Continue: the saved list goes), then Fetch: the green test message and the detected line */
async function testAndFetch(page: Page) {
  await fillNewznab(page);
  await page.getByRole('button', { name: 'Test Connection' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText(/^Connected to a Newznab server \(E2E Newznab\), Usenet only\. Found 1 indexer\. The server type changed/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /^(Fetch|Refresh) Indexers$/ }).click();
  await expect(page.getByText(DETECTED)).toBeVisible({ timeout: 30_000 });
}

/** Fetch without a Test: the fetch finds the other type, removes the list and says so in the amber note */
async function fetchOnly(page: Page) {
  await fillNewznab(page);
  await page.getByRole('button', { name: /^(Fetch|Refresh) Indexers$/ }).click();
  await expect(page.getByText(TYPE_NOTE)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(DETECTED)).toBeVisible();
  await expect(page.getByText('Configured Indexers (0)')).toBeVisible();
}

test.beforeAll(async () => {
  rmab = await Rmab.loginAdmin();
  // The stored list as it is (the GET route shows only indexers the current scenario's Prowlarr lists); read only
  const flags = await rmab.get<{ flagConfigs: unknown[] }>('/api/admin/settings/prowlarr/indexers');
  saved = { indexers: JSON.parse(configValue('prowlarr_indexers') || '[]'), flagConfigs: flags.flagConfigs };
  savedTypeRow = configValue('prowlarr_server_type');
  writeEvidence(`${DIR}/saved-indexers-before.json`, { ...saved, typeRow: savedTypeRow });
});

test.afterAll(async () => {
  // Restore through the API save: it probes fake Prowlarr, stores the type and clears the list, then the list is saved again
  const admin = await Rmab.loginAdmin();
  const put = await admin.raw('PUT', '/api/admin/settings/prowlarr', { url: PROWLARR, apiKey: key() });
  const putBody = await put.json().catch(() => ({}));
  const indexers = await admin.raw('PUT', '/api/admin/settings/prowlarr/indexers', { indexers: saved.indexers.map((i) => ({ ...i, enabled: true })), flagConfigs: saved.flagConfigs });
  await fakeArr.scenario('smoke');
  const list = JSON.parse(configValue('prowlarr_indexers') || '[]') as { id: number }[];
  writeEvidence(`${DIR}/restore.json`, { put: { status: put.status, body: putBody }, indexers: indexers.status, type: configValue('prowlarr_server_type'), list });
  expect(put.ok).toBe(true);
  expect(putBody.serverType).toBe('prowlarr');
  expect(indexers.ok).toBe(true);
  expect(list.map((i) => i.id)).toEqual(saved.indexers.map((i) => i.id));
  expect(configValue('prowlarr_server_type')).toBe(savedTypeRow || 'prowlarr');
});

test('settings: a Prowlarr install shows the one hint and keeps the Prowlarr labels', async ({ page, browser }) => {
  await settledIndexersTab(page);
  await expect(page.getByText(HINT)).toHaveCount(1);
  await expect(page.getByText('Prowlarr Server URL')).toBeVisible();
  await fullShot(page, 'settings-indexers-prowlarr-1280-light');
  await darkShot(browser, 'settings-indexers-prowlarr-375-dark');
});

const UNCONFIRMED = 'Settings saved, but the server did not answer, so its type was not checked. On the Indexers tab, test the connection, then save again.';
const SAVE_PUTS = new Set(['/api/admin/settings/prowlarr', '/api/admin/settings/prowlarr/indexers']);

test('settings: after an unconfirmed save, Download Client has no unsaved change and Indexers keeps Save on (#661)', async ({ browser }) => {
  test.setTimeout(180_000);
  await fakeArr.scenario('newznab');
  for (const view of VIEWS) {
    const ctx = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, viewport: { width: view.width, height: view.height }, colorScheme: view.scheme, storageState: evidencePath('storage-state.json') });
    try {
      const page = await ctx.newPage();
      // The server and list saves answer here as a save whose server did not answer (the real server
      // cannot be made to stop answering between Test and Save); nothing is stored
      await page.route((url) => SAVE_PUTS.has(url.pathname), (route) =>
        route.request().method() !== 'PUT'
          ? route.continue()
          : route.fulfill({ json: route.request().url().endsWith('/indexers') ? { success: true } : { success: true, message: UNCONFIRMED, serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: false } }));
      await settledIndexersTab(page);
      await fillNewznab(page);
      await page.getByRole('button', { name: 'Test Connection' }).click();
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByText(/^Connected to a Newznab server \(E2E Newznab\)/)).toBeVisible({ timeout: 30_000 });
      await page.getByRole('button', { name: 'Save Settings' }).click();
      await expect(page.getByText(UNCONFIRMED)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('button', { name: 'Save Settings' })).toBeEnabled();

      await page.getByRole('button', { name: /Download Client/ }).click();
      await expect(page.getByRole('heading', { name: 'Download Clients' })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(UNCONFIRMED)).toBeVisible();
      await page.waitForTimeout(800);
      await fullShot(page, `unconfirmed-save-download-tab-${view.tag}`);
      await expect(page.getByText('Please test the connection before saving')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Save Settings' })).toBeDisabled();

      await page.getByRole('button', { name: /Indexers/ }).click();
      await expect(page.getByRole('heading', { name: 'Indexer Configuration' })).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(800);
      await fullShot(page, `unconfirmed-save-indexers-tab-${view.tag}`);
      await expect(page.getByRole('button', { name: 'Save Settings' })).toBeEnabled();
    } finally {
      await ctx.close();
    }
  }
});

test('settings: Test finds the Newznab server, clears the Prowlarr indexers, and its one indexer is saved', async ({ page, browser }) => {
  await fakeArr.scenario('newznab');
  const seq = await lastSeq();
  await settledIndexersTab(page);
  await testAndFetch(page);
  await expect(page.getByText(/Searches find nothing until a Usenet client/)).toHaveCount(0); // fake SABnzbd is configured
  await expect(page.getByText('Configured Indexers (0)')).toBeVisible();
  await page.waitForTimeout(400);
  await fullShot(page, 'settings-indexers-newznab-tested-1280-light');
  // The same states in their own contexts (nothing saved there): after Test at 375 dark, and the amber note at both views
  await tabShot(browser, VIEWS[1], 'settings-indexers-newznab-tested', testAndFetch);
  for (const view of VIEWS) await tabShot(browser, view, 'settings-indexers-type-changed-note', fetchOnly);

  await page.locator('div', { hasText: /^E2E Newznab/ }).getByRole('button', { name: 'Add', exact: true }).last().click();
  await page.getByRole('button', { name: 'Add Indexer' }).click();
  await expect(page.getByText('Configured Indexers (1)')).toBeVisible();

  const saveP = page.waitForResponse((r) => r.url().endsWith('/api/admin/settings/prowlarr') && r.request().method() === 'PUT', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Save Settings' }).click();
  const save = await (await saveP).json();
  await expect(page.getByText('Settings saved successfully!')).toBeVisible({ timeout: 30_000 });
  // The test message (its "Add indexers again" is done) does not stay under the save confirmation
  await expect(page.getByText(/^Connected to a Newznab server/)).toHaveCount(0);
  const list = JSON.parse(configValue('prowlarr_indexers') || '[]') as { id: number; name: string }[];
  const records = await since(seq);
  writeEvidence(`${DIR}/switch.json`, { save, type: configValue('prowlarr_server_type'), list, records: records.map(brief) });

  expect(save).toMatchObject({ success: true, serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true });
  expect(configValue('prowlarr_server_type')).toBe('newznab');
  expect(list.map((i) => [i.id, i.name])).toEqual([[1, 'E2E Newznab']]);
  expect(records.some((r) => r.service === 'newznab' && r.query.t === 'caps')).toBe(true);
  await page.waitForTimeout(500);
  await fullShot(page, 'settings-indexers-newznab-1280-light');
  await darkShot(browser, 'settings-indexers-newznab-375-dark');
});

test('grab: phm is searched and fetched on the Newznab server only, the client gets the link RMAB builds, and it becomes available', async () => {
  test.setTimeout(420_000);
  const book: Book = (await fakeArr.books()).phm;
  const seq = await lastSeq();
  const requestId = (await rmab.requestBook(book)).request.id;
  const status = await waitFor('phm available', async () => (statusOf(requestId) === 'available' ? 'available' : null), { timeoutMs: 360_000, intervalMs: 3_000 }).catch(() => statusOf(requestId));
  const records = await since(seq);
  const gets = records.filter((r) => r.service === 'newznab' && r.query.t === 'get');
  const addfile = records.find((r) => r.service === 'sab' && (r.added?.length ?? 0) > 0);
  const history = (column: string) => psql(`select coalesce(${column},'') from download_history where request_id = ${sqlStr(requestId)} order by created_at desc limit 1`);
  // download_history.magnet_link: the download link handed to the download client (the one RMAB builds, stored without the key)
  const storedDownloadLink = history('magnet_link');
  // download_history.torrent_url: the indexer page (the item's <comments>), as for Prowlarr's infoUrl
  const indexerPage = history('torrent_url');
  // The URL the download client fetched, with the key taken out (its parameters compared as a set below)
  const handed = gets[0] ? { origin: `http://${gets[0].host}`, path: gets[0].path, query: Object.fromEntries(Object.entries(gets[0].query).filter(([k]) => k !== 'apikey')) } : null;
  const handedUrl = handed ? `${handed.origin}${handed.path}?${new URLSearchParams(handed.query).toString()}` : '';
  const title = `${book.author} - ${book.title} (Unabridged) [M4B]`;
  const result = {
    requestId, status, handedUrl, storedDownloadLink, indexerPage,
    searches: records.filter((r) => r.service === 'newznab' && r.query.t === 'search').map(brief),
    gets: gets.map((g) => ({ ...brief(g), keyed: g.query.apikey === key(), params: Object.keys(g.query).sort() })),
    prowlarrApi: records.filter((r) => r.service === 'prowlarr' && /^\/(api\/v1\/|\d+\/(api|download))/.test(r.path)).map(brief),
    trackerApi: records.filter((r) => r.service === 'tracker' && r.path === '/api').map(brief),
    addfile: addfile ? { body: addfile.body, added: addfile.added } : null,
    keyLeaks: keyLeaks(records, key(), ALLOWED).map(brief),
  };
  writeEvidence(`${DIR}/grab.json`, result);

  expect(result.searches.length).toBeGreaterThan(0);
  expect(result.prowlarrApi).toEqual([]);
  expect(result.gets.map((g) => [g.host, g.listener, g.query.id, g.keyed])).toEqual([['fake-arr:9595', 9595, 'nz-good', true]]);
  // The URL handed to the download client is exactly the one RMAB builds plus the key; nothing from the feed's link
  expect(result.gets.map((g) => g.params)).toEqual([['apikey', 'id', 't']]);
  expect(handed).toEqual({ origin: 'http://fake-arr:9595', path: '/api', query: { t: 'get', id: 'nz-good' } });
  expect(storedDownloadLink).toBe('http://fake-arr:9595/api?t=get&id=nz-good');
  expect(indexerPage).toBe('http://fake-arr:9595/details/nz-good#comments');
  expect(result.trackerApi).toEqual([]);
  expect(addfile?.body?.filename).toBe(`${title}.nzb`);
  expect(addfile?.added?.map((a) => a.releaseId)).toEqual(['nz-good']);
  expect(result.keyLeaks).toEqual([]);
  expect(status).toBe('available');
});

test('rss: the RSS job polls the Newznab server without a query', async () => {
  const body = await rmab.get<{ indexers: Record<string, unknown>[]; flagConfigs: unknown[] }>('/api/admin/settings/prowlarr/indexers');
  const put = await rmab.raw('PUT', '/api/admin/settings/prowlarr/indexers', { indexers: body.indexers.map((i) => ({ ...i, enabled: true, rssEnabled: true })), flagConfigs: body.flagConfigs });
  expect(put.ok).toBe(true);
  const seq = await lastSeq();
  await rmab.triggerScheduledJob('monitor_rss_feeds');
  const poll = await waitFor('RSS poll on 9595', async () => (await since(seq)).find((r) => r.service === 'newznab' && r.query.t === 'search'), { timeoutMs: 90_000, intervalMs: 2_000 });
  writeEvidence(`${DIR}/rss.json`, brief(poll));
  expect(poll.query.q).toBeUndefined();
  expect(poll.query.cat).toBe('3030');
  expect(poll.listener).toBe(9595);
});

test('errors: an <error> reply and an HTTP 500 are reported without "Prowlarr" and without the key', async () => {
  const book: Book = (await fakeArr.books()).martian;
  await loadDefinition({ name: 'nz-errors-635', newznab: { queryErrors: [{ contains: '', code: 900, description: 'Scenario refused this search' }] }, releases: [usenetRelease('nz-redirect')] });
  martianId = (await rmab.requestBook(book)).request.id;
  const row = await waitFor('martian parked', async () => (statusOf(martianId) === 'awaiting_search' ? statusOf(martianId) : null), { timeoutMs: 180_000, intervalMs: 2_000 });
  const refused = await rmab.post<{ searchFailures?: { errors: string[] } }>(`/api/requests/${martianId}/interactive-search`, {});

  await loadDefinition({ name: 'nz-http500-635', newznab: { queryStatuses: [{ contains: '', status: 500 }] }, releases: [usenetRelease('nz-redirect')] });
  const broken = await rmab.post<{ searchFailures?: { errors: string[] } }>(`/api/requests/${martianId}/interactive-search`, {});
  writeEvidence(`${DIR}/errors.json`, { row, refused: refused.searchFailures, broken: broken.searchFailures });

  expect(refused.searchFailures?.errors.join(' ')).toContain('E2E Newznab: Scenario refused this search');
  expect(broken.searchFailures?.errors.join(' ')).toContain('HTTP 500');
  for (const text of [refused, broken].map((r) => JSON.stringify(r.searchFailures))) {
    expect(text).not.toContain('Prowlarr');
    expect(text).not.toContain(key());
  }
});

test('guard: a pick whose link is on another host is refused and nothing is fetched there', async () => {
  test.skip(!martianId, 'needs the martian request from the errors test');
  const seq = await lastSeq();
  const res = await rmab.raw('POST', `/api/requests/${martianId}/select-torrent`, {
    torrent: { guid: 'nz-good', title: 'Invented - Picked Elsewhere [M4B]', size: 300 * 1024 * 1024, seeders: 0, indexer: 'E2E Newznab', indexerId: 1, protocol: 'usenet', publishDate: '2026-09-01T00:00:00Z', downloadUrl: 'http://tracker.e2e:9797/api?t=get&id=nz-good' },
  });
  const body = await res.json().catch(() => ({}));
  await new Promise((r) => setTimeout(r, 3000));
  const tracker = (await since(seq)).filter((r) => r.service === 'tracker');
  writeEvidence(`${DIR}/refused-pick.json`, { status: res.status, body, tracker: tracker.map(brief) });
  expect(res.status).toBe(400);
  expect(JSON.stringify(body)).toContain('Download URL');
  expect(tracker).toEqual([]);
});

test('redirect: a t=get that redirects to the tracker is followed without the key', async () => {
  test.skip(!martianId, 'needs the martian request from the errors test');
  await loadDefinition({ name: 'nz-redirect-635', releases: [usenetRelease('nz-redirect', { grab: { redirects: ['tracker'] } })] });
  const search = await rmab.post<{ results: { downloadUrl?: string; title: string }[] }>(`/api/requests/${martianId}/interactive-search`, {});
  const pick = search.results.find((r) => r.title.endsWith('nz-redirect'));
  const seq = await lastSeq();
  const res = await rmab.raw('POST', `/api/requests/${martianId}/select-torrent`, { torrent: pick });
  const add = await waitFor('SAB add of nz-redirect', async () => (await since(seq)).find((r) => r.service === 'sab' && r.added?.some((a) => a.releaseId === 'nz-redirect')), { timeoutMs: 90_000, intervalMs: 2_000 }).catch(() => undefined);
  const records = await since(seq);
  const hops = records.filter((r) => r.service === 'tracker');
  writeEvidence(`${DIR}/redirect.json`, { pickLink: pick?.downloadUrl, select: res.status, hops: hops.map(brief), headersCarryKey: hops.some((h) => JSON.stringify(h.headers).includes(key())), added: add?.added, keyLeaks: keyLeaks(records, key(), ALLOWED).map(brief) });

  expect(pick?.downloadUrl).toBe('http://fake-arr:9595/api?t=get&id=nz-redirect');
  expect(res.status).toBe(200);
  expect(hops.map((h) => [h.host, h.path])).toEqual([['tracker.e2e:9797', '/t/nz-redirect/0']]);
  expect(hops.some((h) => JSON.stringify(h).includes(key()))).toBe(false);
  expect(add?.added?.map((a) => a.releaseId)).toEqual(['nz-redirect']);
  expect(keyLeaks(records, key(), ALLOWED)).toEqual([]);
  expect(keyLeaks(await fakeArr.requests(), key(), ALLOWED)).toEqual([]);
});

test('logs: the key is in no RMAB log line', async () => {
  const lines = stackLogsSync('rmab').split('\n').filter((l) => l.includes(key()));
  writeEvidence(`${DIR}/rmab-log-canary.txt`, `${lines.length} line(s)\n${lines.slice(0, 5).join('\n')}\n`);
  expect(lines).toEqual([]);
});

test.describe('wizard', () => {
  /** Stage the wizard on its Prowlarr step (setup marked incomplete, the page's own step state moved) */
  async function prowlarrStep(browser: Browser, scheme: 'light' | 'dark', width: number) {
    const ctx = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, viewport: { width, height: 900 }, colorScheme: scheme, storageState: undefined });
    const page = await ctx.newPage();
    await page.goto('/setup');
    await page.getByRole('heading').first().waitFor();
    /* eslint-disable @typescript-eslint/no-explicit-any -- React fiber internals are untyped */
    const found = await page.evaluate(() => {
      const el = document.querySelector('h1, h2') as any;
      const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))!;
      for (let f = el[fiberKey]; f; f = f.return) {
        for (let h = f.memoizedState; h && typeof h === 'object' && 'next' in h; h = h.next) {
          const s = h.memoizedState;
          if (s && typeof s === 'object' && 'currentStep' in s && h.queue?.dispatch) {
            (window as any).__setStep = (n: number) => h.queue.dispatch((p: any) => ({ ...p, backendMode: 'audiobookshelf', currentStep: n }));
            return true;
          }
        }
      }
      return false;
    });
    expect(found).toBe(true);
    const heading = page.getByRole('heading', { name: 'Configure Prowlarr' });
    for (let n = 2; n < 15 && !(await heading.isVisible()); n++) {
      await page.evaluate((step) => (window as any).__setStep(step), n);
      await page.waitForTimeout(150);
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    await expect(heading).toBeVisible();
    return { ctx, page };
  }

  async function fetchFrom(page: Page, url: string) {
    await page.getByPlaceholder('http://localhost:9696').fill(url);
    await page.getByPlaceholder('Enter your Prowlarr API key').fill(key());
    await page.getByRole('button', { name: /^(Fetch|Refresh) Indexers$/ }).click();
  }

  test('the Prowlarr step: the hint, a Newznab server detected, Prowlarr listed as today (staged)', async ({ browser }) => {
    test.setTimeout(240_000);
    await fakeArr.scenario('smoke');
    psql(`update configuration set value = 'false' where key = 'setup_completed'`);
    try {
      for (const view of [{ scheme: 'light' as const, width: 1280, tag: '1280-light' }, { scheme: 'dark' as const, width: 375, tag: '375-dark' }]) {
        const { ctx, page } = await prowlarrStep(browser, view.scheme, view.width);
        await expect(page.getByText(HINT)).toHaveCount(1);
        await fetchFrom(page, PROWLARR);
        await expect(page.getByText('E2E Torrents')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByText('Newznab server detected (Usenet only)')).toHaveCount(0);
        await page.waitForTimeout(400);
        await fullShot(page, `wizard-prowlarr-step-prowlarr-${view.tag}-STAGED`);

        await fetchFrom(page, NEWZNAB);
        await expect(page.getByText('Newznab server detected (Usenet only)')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByText('E2E Newznab')).toBeVisible();
        await expect(page.getByText('E2E Torrents')).toHaveCount(0);
        await page.waitForTimeout(400);
        await fullShot(page, `wizard-prowlarr-step-newznab-${view.tag}-STAGED`);
        await ctx.close();
      }
    } finally {
      psql(`update configuration set value = 'true' where key = 'setup_completed'`);
    }
    expect(configValue('setup_completed')).toBe('true');
  });
});

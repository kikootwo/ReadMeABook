/**
 * Component: E2E upgrade spec (last release seeded on fresh volumes → branch image on the same volumes)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * run.mjs --upgrade-from <tag> --offline-fixtures runs this file twice: E2E_PHASE=upgrade-seed on the release image,
 * then E2E_PHASE=upgrade-verify on the branch image. Both phases use image-generated secrets that
 * persist in the config volume (the real upgrade path). Exact per-table row counts are taken by
 * run.mjs on the host (docker exec psql) after each phase; this spec covers the app-level checks.
 */

import { test, expect } from '@playwright/test';
import { env, writeEvidence, waitFor, fakeArr, snap, urls, loginAdminUi, Rmab, execBridgeAvailable, EXEC_BRIDGE_SKIP } from '../lib/harness';
import { psql, sqlStr } from './regressions/242-helpers';
import { setTagging } from './regressions/232-tag-helpers';

const phase = process.env.E2E_PHASE;

// #302: watches made on the release image must read as entire catalog after the upgrade
const WATCH = { authorAsin: 'B0E2EUPGAU', authorName: 'Pellam Ostrowyne', seriesAsin: 'B0E2EUPGSE', seriesTitle: 'The Lanternwick Papers (E2E)' };

test.skip(phase !== 'upgrade-seed' && phase !== 'upgrade-verify', 'upgrade spec only runs via run.mjs --upgrade-from');

/** What a request card shows of its book (#325a: unchanged until a library scan follows it). */
const shownBook = (a: { title?: string; author?: string; narrator?: string | null; coverArtUrl?: string | null } | undefined) => ({ title: a?.title, author: a?.author, narrator: a?.narrator ?? null, coverArtUrl: a?.coverArtUrl ?? null });

test('upgrade-seed: seed requests on the release image', async () => {
  test.skip(phase !== 'upgrade-seed');
  const rmab = await Rmab.loginAdmin();
  const books = await fakeArr.books();
  await fakeArr.scenario('preview');
  for (const key of ['phm', 'martian', 'artemis']) await rmab.requestBook(books[key]);
  const status = async (key: string) => (await rmab.findRequest(books[key].asin))?.status;
  await waitFor('phm downloaded or available', async () => ['downloaded', 'available'].includes(await status('phm')), { timeoutMs: 300_000, intervalMs: 3_000 });
  await waitFor('martian downloading', async () => (await status('martian')) === 'downloading', { timeoutMs: 180_000, intervalMs: 3_000 });
  await waitFor('artemis failed', async () => (await status('artemis')) === 'failed', { timeoutMs: 300_000, intervalMs: 3_000 });
  const requests = await rmab.get<{ requests: any[] }>('/api/requests?limit=100');
  expect(requests.requests.length).toBe(3);
  await rmab.post('/api/user/watched-authors', { authorAsin: WATCH.authorAsin, authorName: WATCH.authorName });
  await rmab.post('/api/user/watched-series', { seriesAsin: WATCH.seriesAsin, seriesTitle: WATCH.seriesTitle });
  writeEvidence('upgrade/before.json', {
    statuses: Object.fromEntries(requests.requests.map((r) => [r.audiobook?.audibleAsin, r.status])),
    shown: Object.fromEntries(requests.requests.map((r) => [r.audiobook?.audibleAsin, shownBook(r.audiobook)])),
    health: await (await fetch(`${urls.rmab()}/api/health`)).json().catch(() => null),
  });
});

test('upgrade-verify: branch image keeps requests, logins and decryptable secrets', async ({ page }) => {
  test.skip(phase !== 'upgrade-verify');
  const before = JSON.parse(env('E2E_UPGRADE_BEFORE'));
  expect((await fetch(`${urls.rmab()}/api/health`)).ok).toBe(true);

  // Admin login still works (password hash + JWT secrets carried over in the config volume).
  const rmab = await Rmab.loginAdmin();

  // Statuses that cannot move on their own survived the upgrade.
  const requests = await rmab.get<{ requests: any[] }>('/api/requests?limit=100');
  expect(requests.requests.length).toBe(Object.keys(before.statuses).length);
  for (const r of requests.requests) {
    const was = before.statuses[r.audiobook?.audibleAsin];
    if (was === 'failed' || was === 'available') expect.soft(r.status, `status of ${r.audiobook?.title}`).toBe(was);
  }

  // #325a: the startup schema sync added audiobooks.library_asin (nullable), null on every row, and
  // every request shows its book exactly as before (the overlay needs a value only a scan writes).
  const shownBefore = before.shown;
  const shownAfter = Object.fromEntries(requests.requests.map((r) => [r.audiobook?.audibleAsin, shownBook(r.audiobook)]));
  writeEvidence('upgrade/325a-shown.json', { before: shownBefore, after: shownAfter, libraryAsins: requests.requests.map((r) => r.audiobook?.libraryAsin ?? null) });
  expect.soft(shownAfter, 'request cards show their books as before').toEqual(shownBefore);
  expect.soft(requests.requests.map((r) => r.audiobook?.libraryAsin ?? null), 'effective libraryAsin null').toEqual(requests.requests.map(() => null));
  if (execBridgeAvailable()) {
    const column = psql("select is_nullable from information_schema.columns where table_name = 'audiobooks' and column_name = 'library_asin'");
    const set = psql('select count(*) from audiobooks where library_asin is not null');
    const rows = psql("select concat_ws('|', (select count(*) from requests), (select count(*) from audiobooks))");
    writeEvidence('upgrade/325a-column.json', { column, set, rows });
    expect(column, 'audiobooks.library_asin exists, nullable').toBe('YES');
    expect(set, 'library_asin null on every seeded row').toBe('0');
  } else {
    test.info().annotations.push({ type: 'skipped-check', description: `library_asin: ${EXEC_BRIDGE_SKIP}` });
  }

  // Encrypted settings still decrypt: an interactive search needs the stored Prowlarr key, and
  // fake Prowlarr only answers 200 for the exact canary value.
  await fakeArr.scenario('preview');
  const since = (await fakeArr.requests()).at(-1)?.seq ?? 0;
  const failed = requests.requests.find((r) => r.status === 'failed');
  expect(failed, 'a failed request to search for').toBeTruthy();

  // The startup schema sync added requests.auto_rerequest_count (NOT NULL DEFAULT 0) and the
  // failed row seeded on the release image reads 0.
  if (execBridgeAvailable()) {
    const column = psql("select count(*) from information_schema.columns where table_name = 'requests' and column_name = 'auto_rerequest_count'");
    const count = psql(`select auto_rerequest_count from requests where id = ${sqlStr(failed.id)}`);
    writeEvidence('upgrade/auto-rerequest-count.json', { column, failedRequestId: failed.id, count });
    expect(column, 'requests.auto_rerequest_count exists').toBe('1');
    expect(count, 'the seeded failed row reads 0').toBe('0');
  } else {
    test.info().annotations.push({ type: 'skipped-check', description: `auto_rerequest_count: ${EXEC_BRIDGE_SKIP}` });
  }
  // #302: startup schema sync added new_releases_since (nullable) to both watch tables; the
  // watches seeded on the release image read null = entire catalog
  type Watch = { authorAsin?: string; seriesAsin?: string; newReleasesOnly?: boolean; newReleasesSince?: string | null };
  const authors = await rmab.get<{ authors: Watch[] }>('/api/user/watched-authors');
  const series = await rmab.get<{ series: Watch[] }>('/api/user/watched-series');
  const watchedAuthor = authors.authors.find((a) => a.authorAsin === WATCH.authorAsin);
  const watchedSeries = series.series.find((s) => s.seriesAsin === WATCH.seriesAsin);
  expect(watchedAuthor, 'seeded watched author kept').toMatchObject({ newReleasesOnly: false, newReleasesSince: null });
  expect(watchedSeries, 'seeded watched series kept').toMatchObject({ newReleasesOnly: false, newReleasesSince: null });
  if (execBridgeAvailable()) {
    const columns = psql("select table_name || '.' || is_nullable from information_schema.columns where column_name = 'new_releases_since' and table_name in ('watched_authors', 'watched_series') order by table_name");
    const values = psql(`select (select count(*) from watched_authors where author_asin = ${sqlStr(WATCH.authorAsin)} and new_releases_since is null), (select count(*) from watched_series where series_asin = ${sqlStr(WATCH.seriesAsin)} and new_releases_since is null)`);
    writeEvidence('upgrade/302-watch-columns.json', { columns, nullSeededRows: values, watchedAuthor, watchedSeries });
    expect(columns.split(/\s+/), 'new_releases_since exists, nullable, on both tables').toEqual(['watched_authors.YES', 'watched_series.YES']);
    expect(values.split(/\s+/), 'seeded watches read null').toEqual(['1', '1']);
  } else {
    test.info().annotations.push({ type: 'skipped-check', description: `new_releases_since: ${EXEC_BRIDGE_SKIP}` });
  }
  // #232: the startup schema sync added requests.approval_bypassed_by (nullable), NULL on every
  // seeded row. Required, never skipped: without the exec bridge this check fails (soft, so the
  // checks below still run and report).
  expect.soft(execBridgeAvailable(), `approval_bypassed_by: ${EXEC_BRIDGE_SKIP}`).toBe(true);
  if (execBridgeAvailable()) {
    const column = psql("select is_nullable from information_schema.columns where table_name = 'requests' and column_name = 'approval_bypassed_by'");
    const rows = psql('select count(*) from requests');
    const set = psql('select count(*) from requests where approval_bypassed_by is not null');
    writeEvidence('upgrade/232-approval-bypassed-by.json', { column, rows, set });
    expect(column, 'requests.approval_bypassed_by exists, nullable').toBe('YES');
    expect(Number(rows), 'seeded requests').toBeGreaterThanOrEqual(3);
    expect(set, 'approval_bypassed_by NULL on every seeded row').toBe('0');
  }
  // #542: the startup schema sync added requests."explicit" (NOT NULL, default false), false on
  // every seeded row, and the request list carries it. Required like the check above.
  expect.soft(execBridgeAvailable(), `explicit: ${EXEC_BRIDGE_SKIP}`).toBe(true);
  if (execBridgeAvailable()) {
    const column = psql("select concat_ws('|', is_nullable, column_default) from information_schema.columns where table_name = 'requests' and column_name = 'explicit'");
    const rows = psql('select count(*) from requests');
    const set = psql('select count(*) from requests where "explicit"');
    const listed = (await rmab.get<{ requests: { explicit?: unknown }[] }>('/api/requests?take=100')).requests.map((r) => r.explicit);
    writeEvidence('upgrade/542-explicit.json', { column, rows, set, listed });
    expect(column, 'requests.explicit exists, NOT NULL, default false').toBe('NO|false');
    expect(Number(rows), 'seeded requests').toBeGreaterThanOrEqual(3);
    expect(set, 'explicit false on every seeded row').toBe('0');
    expect(listed.length > 0 && listed.every((v) => v === false), 'GET /api/requests rows carry explicit: false').toBe(true);
  }
  // #231: the startup schema sync added users.discord_user_id (nullable, unique), NULL on every
  // seeded row. Required like the checks above.
  expect.soft(execBridgeAvailable(), `discord_user_id: ${EXEC_BRIDGE_SKIP}`).toBe(true);
  if (execBridgeAvailable()) {
    const column = psql("select is_nullable from information_schema.columns where table_name = 'users' and column_name = 'discord_user_id'");
    const users = psql('select count(*) from users');
    const set = psql('select count(*) from users where discord_user_id is not null');
    const index = psql("select indexdef from pg_indexes where tablename = 'users' and indexdef like '%UNIQUE%(discord_user_id)%'");
    writeEvidence('upgrade/231-discord-user-id.json', { column, users, set, index });
    expect(column, 'users.discord_user_id exists, nullable').toBe('YES');
    expect(Number(users), 'seeded users').toBeGreaterThanOrEqual(1);
    expect(set, 'discord_user_id NULL on every seeded row').toBe('0');
    expect(index, 'unique index on users.discord_user_id').toMatch(/^CREATE UNIQUE INDEX \S+ ON public\.users USING btree \(discord_user_id\)$/);
  }
  // #231: the startup schema sync added requests.discord_cards (Json, nullable), NULL on every
  // seeded row (only the running bot writes it). Required like the checks above.
  expect.soft(execBridgeAvailable(), `discord_cards: ${EXEC_BRIDGE_SKIP}`).toBe(true);
  if (execBridgeAvailable()) {
    const column = psql("select concat_ws('|', is_nullable, data_type) from information_schema.columns where table_name = 'requests' and column_name = 'discord_cards'");
    const rows = psql('select count(*) from requests');
    const set = psql('select count(*) from requests where discord_cards is not null');
    writeEvidence('upgrade/231-discord-cards.json', { column, rows, set });
    expect(column, 'requests.discord_cards exists, nullable, jsonb').toBe('YES|jsonb');
    expect(Number(rows), 'seeded requests').toBeGreaterThanOrEqual(3);
    expect(set, 'discord_cards NULL on every seeded row').toBe('0');
  }
  // #624: the startup schema sync added requests.access_request (NOT NULL, default false), false on
  // every seeded row. Then (Audiobookshelf only: requester tags are an Audiobookshelf setting), with
  // requester tags on, a second user's request for the seeded book in the library is an access request
  // (201, no download record); that user and row are removed again so run.mjs's exact row counts still
  // compare. Under --backend plex only the column is checked. Required like the checks above.
  expect.soft(execBridgeAvailable(), `access_request: ${EXEC_BRIDGE_SKIP}`).toBe(true);
  if (execBridgeAvailable()) await verifyAccessRequestColumn(rmab);

  const search = await rmab.post<any>(`/api/requests/${failed.id}/interactive-search`, {});
  writeEvidence('upgrade/interactive-search.json', search);
  const searches = (await fakeArr.requests(since)).filter((r) => r.service === 'prowlarr' && r.path === '/api/v1/search');
  expect(searches.length).toBeGreaterThan(0);
  expect(searches.every((r) => r.headers['x-api-key'] === env('PROWLARR_API_KEY') && r.status === 200)).toBe(true);

  // UI login in either backend mode (Plex mode: through the "Admin Login" toggle).
  await loginAdminUi(page);
  await page.goto('/requests');
  await snap(page, 'upgrade', 'requests-after-upgrade');
});

async function verifyAccessRequestColumn(rmab: Rmab) {
  const column = psql("select concat_ws('|', data_type, is_nullable, column_default) from information_schema.columns where table_name = 'requests' and column_name = 'access_request'");
  const rows = psql('select count(*) from requests');
  const set = psql('select count(*) from requests where access_request');
  const checkColumn = () => {
    expect(column, 'requests.access_request exists, boolean, NOT NULL, default false').toBe('boolean|NO|false');
    expect(Number(rows), 'seeded requests').toBeGreaterThanOrEqual(3);
    expect(set, 'access_request false on every seeded row').toBe('0');
  };
  if (env('E2E_BACKEND') === 'plex') {
    writeEvidence('upgrade/624-access-request.json', { backend: 'plex', column, rows, set, access: 'skipped: requester tags are Audiobookshelf only' });
    return checkColumn();
  }
  const books = await fakeArr.books();
  const phm = await rmab.findRequest(books.phm.asin);
  if (phm && phm.status !== 'available') {
    await rmab.triggerScheduledJob('plex_recently_added_check');
    await waitFor('phm available', async () => (await rmab.findRequest(books.phm.asin))?.status === 'available', { timeoutMs: 180_000, intervalMs: 3_000 }).catch(() => null);
  }
  const phmStatus = (await rmab.findRequest(books.phm.asin))?.status ?? null;
  const name = `u624${Date.now().toString(36).slice(-5)}`;
  const made = await rmab.raw('POST', '/api/admin/users', { username: name, password: `e2e-${name}-pass` });
  const userId: string = (await made.json()).user.id;
  const history = () => psql('select count(*) from download_history');
  const historyBefore = history();
  const access: Record<string, unknown> = {};
  try {
    expect((await rmab.raw('PUT', `/api/admin/users/${userId}`, { role: 'user', autoApproveRequests: false })).status).toBe(200);
    await setTagging(rmab, true);
    const login = await (await fetch(`${urls.rmab()}/api/auth/local/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: name, password: `e2e-${name}-pass` }) })).json();
    const res = await new Rmab(login.accessToken).requestBook(books.phm).catch((e: Error) => ({ error: e.message }));
    Object.assign(access, { res, historyAfter: history() });
  } finally {
    await setTagging(rmab, false).catch(() => undefined);
    psql(`delete from requests where user_id = ${sqlStr(userId)}; delete from users where id = ${sqlStr(userId)};`);
  }
  writeEvidence('upgrade/624-access-request.json', { column, rows, set, phmStatus, historyBefore, access });
  checkColumn();
  expect.soft(phmStatus, 'precondition: the seeded book is available').toBe('available');
  const req = (access.res as { request?: { accessRequest?: boolean; status?: string } }).request;
  expect.soft(req?.accessRequest, `an access request: ${JSON.stringify(access.res)}`).toBe(true);
  expect.soft(req?.status, 'waiting for approval').toBe('awaiting_approval');
  expect.soft(access.historyAfter, 'no download record').toBe(historyBefore);
}

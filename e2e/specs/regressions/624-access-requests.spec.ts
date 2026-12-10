/**
 * Component: E2E regression #624 (ask for access to a book already in the library; requester tags)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Run with: --offline-fixtures --overrides abs-fake-metadata (real ABS, generated audio). Schedules off.
 * Setup: alice<r> (auto-approve) requests a made-up book K, the admin manual-imports generated audio, the
 * ABS item gets K's ASIN, the recently-added check → available. K is seeded first in Popular (home page
 * card); K's details JSON is replayed in the browser (offline RMAB has no metadata; the access state
 * comes from the real search JSON).
 * Test 1, tagging off: K's card overlay and modal show main's "In Your Library" (class checked), the
 * Popular JSON has no libraryAccess key, carol's POST → 409 AlreadyAvailable. Shots 1280 light, 375 dark.
 * Every card and modal state (off, request, requested, granted, denied) is shot at 1280 light and 375
 * dark: while the user has no access the card has main's tone for the same request state (request none,
 * requested blue, denied red) and the modal shows neither the In Your Library badge nor Download files;
 * off and granted keep both.
 * Test 2, tagging on:
 *  2. carol (approval) presses Request on the card → toast "Access requested", "Access Requested";
 *     Access request pill on the dashboard approval card (own row under the title at 1280, 1024 and 375; the title keeps the row),
 *     the requests table and carol's My Requests; the approval card's details window offers nothing
 *     that starts work, the row menu offers Delete Request. erin (approval) and frank (approval) ask through the API. Web
 *     approve (carol), token approve (frank) → available, req:<user> on K's item. After each approval
 *     the spec waits up to 90 s for the job queue to go quiet (recorded, not asserted).
 *  3. dave (auto) presses Request → toast "Access granted", back to "In Your Library"; the admin's POST
 *     → 201 available. With the Explicit mark setting on (adds Mark explicit to an ordinary request), the
 *     row menu of dave's granted access request offers nothing that starts work or marks it, while
 *     alice's ordinary available request of K in the same table offers Mark explicit (shots).
 *  4. erin denied → "Access Denied" (card, modal); a second POST → 409 DuplicateRequest.
 *  5. hank (approval) waits; a full library scan and a recently-added check leave it waiting, unmarked,
 *     untagged.
 *  6. carol's granted access request deleted from the requests table (dialog shot): success toast "Access
 *     request deleted. The book stays in the library.", K's files (sha list), ABS item and alice's request unchanged. Bulk delete of
 *     frank's → refused.
 *  8. An admin pick on hank's waiting access request → 400, unchanged; select-torrent on erin's denied
 *     one → 409.
 *  9. (#659, after 6) alice reports an issue on K (POST /api/audiobooks/:asin/report-issue → 201): hank
 *     (no access) gets hasReportedIssue in the search JSON but his details window shows no "Issue
 *     Reported"; dave (granted) sees it. Shots issue-badge-{no,with}-access-{1280-light,375-dark}.
 *  Footprint (the run must fail while the behaviour is wrong): no search/download/import job row for
 *  any access request id, download_history for K unchanged, no fake Prowlarr search or client add from
 *  them; positive control: alice's normal request for a fixture book does reach fake Prowlarr and the
 *  fake download client in the same run.
 * Not here: bulk approve (posts to the same approve route per row; unit-tested), Discord (no gateway),
 * shelf sync and watched lists (automatic callers; unit-tested).
 */

import { test, expect, type Browser } from '@playwright/test';
import { Abs, authState, ctl, execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, Rmab, waitFor, writeEvidence, type Book } from '../../lib/harness';
import { psql, shas, sqlStr } from './242-helpers';
import { disableSchedules, FAKE_PROXY, printenv, waitStartupSettled } from './284-helpers';
import { madeUpBook, requestStatus, runJob, setTagging } from './232-tag-helpers';
import { createToken, inDays, setApprovalSetting } from './558-token-helpers';
import {
  accessRow, adminViewer, ask, cardAndModal, deliverK, expectNoAccessLook, footprint, historyRows, hoverCard, issueBadge, jobRows, lastSeq, pageFor, parseRow,
  grantedRowMenus, popularEntry, reqTags, rowMenu, settleQueue, shot, user, type User,
} from './624-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);

const DIR = '624-access';
const RUN = Date.now().toString(36).slice(-5);
const K: Book = madeUpBook(`B0E${RUN.toUpperCase()}K6`, `Keepwords${RUN}`);
const MAIN_OVERLAY = 'w-full py-2.5 px-4 rounded-xl font-semibold text-sm text-center bg-emerald-500 text-white backdrop-blur-md shadow-lg shadow-emerald-500/25';
const MAIN_MODAL = 'w-full py-3 px-4 rounded-xl font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-900/30';
const disabledJobs: string[] = [];
const S: { admin?: Rmab; abs?: Abs; users: Record<string, User>; k?: Awaited<ReturnType<typeof deliverK>> } = { users: {} };

test.beforeAll(async () => {
  test.setTimeout(900_000);
  for (const service of ['abs', 'rmab']) expect(printenv(service, 'HTTPS_PROXY'), `${service} needs --overrides abs-fake-metadata`).toBe(FAKE_PROXY);
  S.admin = await Rmab.loginAdmin();
  S.abs = await Abs.login();
  await disableSchedules(S.admin, disabledJobs);
  await waitStartupSettled();
  await setTagging(S.admin, false);
  for (const [key, auto] of [['alice', true], ['carol', false], ['dave', true], ['erin', false], ['frank', false], ['hank', false]] as const) {
    S.users[key] = await user(S.admin, `${key}${RUN}`, auto);
  }
  S.k = await deliverK(S.admin, S.abs, S.users.alice, K);
  writeEvidence(`${DIR}/setup.json`, { run: RUN, k: K, delivered: S.k, users: Object.fromEntries(Object.entries(S.users).map(([k, u]) => [k, u.v.id])) });
});

test.afterAll(async () => {
  const rmab = await Rmab.loginAdmin();
  for (const id of disabledJobs.splice(0)) await rmab.raw('PUT', `/api/admin/jobs/${id}`, { enabled: true });
  await setTagging(rmab, false).catch(() => undefined);
});

test('#624 tagging off: a library book looks and answers exactly as on main', async ({ browser }) => {
  test.setTimeout(600_000);
  const carol = S.users.carol;
  const entry = await popularEntry(carol.rmab, K.asin);
  const post = await ask(carol.rmab, K);
  const ui = await cardAndModal(browser, carol, K, DIR, 'off');
  writeEvidence(`${DIR}/off-dom.json`, { entry, post, ui, rowsForCarol: accessRow(carol.v.id, K.asin) });

  expect.soft(entry?.isAvailable, 'precondition: K in the library').toBe(true);
  expect.soft(entry && 'libraryAccess' in entry, 'no libraryAccess key').toBe(false);
  expect.soft(post.status).toBe(409);
  expect.soft(post.body?.error).toBe('AlreadyAvailable');
  expect.soft(accessRow(carol.v.id, K.asin), 'nothing created').toBe('');
  expect.soft({ text: ui.card.text, className: ui.card.className }, 'card overlay = main').toEqual({ text: 'In Your Library', className: MAIN_OVERLAY });
  for (const m of [ui.modal1280, ui.modal375]) expect.soft(m, 'modal = main (badge, Download files)').toEqual({ text: 'In Your Library', disabled: true, className: MAIN_MODAL, badge: 1, download: 1 });
  expect.soft([ui.card.tone, ui.card375.tone], 'card tone = main').toEqual(['emerald', 'emerald']);
});

test('#624 tagging on: access requests grant a tag and never search or download', async ({ browser }) => {
  test.setTimeout(1_800_000);
  const admin = S.admin!;
  const abs = S.abs!;
  const k = S.k!;
  const { carol, dave, erin, frank, hank, alice } = S.users;
  const ev: Record<string, unknown> = {};
  await setTagging(admin, true);
  await settleQueue();
  const seq0 = await lastSeq();
  const history0 = historyRows(K.asin);
  const accessIds: string[] = [];
  const rowOf = (u: User) => parseRow(accessRow(u.v.id, K.asin));

  // 2. carol presses Request on the card; erin and frank ask through the API
  ev.carolBefore = await cardAndModal(browser, carol, K, DIR, 'on-request');
  {
    const { ctx, page } = await pageFor(browser, carol.v, K, 1280, 900, false);
    const card = await hoverCard(page, K);
    await card.overlay.click();
    await expect(page.getByText('Access requested', { exact: true })).toBeVisible({ timeout: 30_000 });
    await shot(page, DIR, 'on-requested-toast-1280-light');
    await ctx.close();
  }
  const carolRow = rowOf(carol);
  accessIds.push(carolRow.id);
  ev.carolRequested = await cardAndModal(browser, carol, K, DIR, 'on-requested');
  for (const u of [erin, frank]) {
    const r = await ask(u.rmab, K);
    ev[`${u.name}Post`] = { status: r.status, accessRequest: r.body?.request?.accessRequest, requestStatus: r.body?.request?.status };
    accessIds.push(rowOf(u).id);
  }
  Object.assign(ev, await pills(browser, carol));

  // Web approve (carol), token approve (frank)
  const web = await admin.raw('POST', `/api/admin/requests/${carolRow.id}/approve`, { action: 'approve' });
  ev.webApprove = { status: web.status, body: await web.json().catch(() => null), settle: await settleQueue() };
  await setApprovalSetting(admin, true);
  const token = await createToken(admin, { name: `e2e-624-${RUN}`, canApproveRequests: true, expiresAt: inDays(30) });
  const frankId = rowOf(frank).id;
  const viaToken = token.token ? await token.token.client.raw('POST', `/api/admin/requests/${frankId}/approve`, { action: 'approve' }) : null;
  ev.tokenApprove = { created: token.status, status: viaToken?.status ?? null, body: await viaToken?.json().catch(() => null), settle: await settleQueue() };
  ev.afterApprovals = { carol: rowOf(carol), frank: rowOf(frank), tags: await reqTags(abs, k.itemId) };

  // 3. dave presses Request (auto-approved): granted at once; the admin's POST likewise
  {
    const { ctx, page } = await pageFor(browser, dave.v, K, 1280, 900, false);
    const card = await hoverCard(page, K);
    ev.daveBefore = card.text;
    await card.overlay.click();
    await expect(page.getByText('Access granted', { exact: true })).toBeVisible({ timeout: 30_000 });
    await shot(page, DIR, 'on-granted-toast-1280-light');
    await card.card.hover();
    // K's own overlay (another card can come first on the page)
    ev.daveAfter = (await card.overlay.innerText()).trim();
    await ctx.close();
  }
  accessIds.push(rowOf(dave).id);
  const adminPost = await ask(admin, K);
  ev.adminPost = { status: adminPost.status, accessRequest: adminPost.body?.request?.accessRequest, requestStatus: adminPost.body?.request?.status };
  if (adminPost.body?.request?.id) accessIds.push(adminPost.body.request.id);
  ev.settle3 = await settleQueue();
  ev.granted = { dave: rowOf(dave), daveCard: await cardAndModal(browser, dave, K, DIR, 'on-granted'), tags: await reqTags(abs, k.itemId) };
  ev.grantedMenus = await grantedRowMenus(browser, admin, K, { granted: dave.name, ordinary: alice.name }, DIR);

  // 4. erin denied → Access Denied; a second POST → 409 DuplicateRequest
  const erinId = rowOf(erin).id;
  const deny = await admin.raw('POST', `/api/admin/requests/${erinId}/approve`, { action: 'deny' });
  ev.deny = { status: deny.status, entry: (await popularEntry(erin.rmab, K.asin))?.libraryAccess ?? null, again: await ask(erin.rmab, K), ui: await cardAndModal(browser, erin, K, DIR, 'on-denied') };

  // 5. hank waits through a full scan and a recently-added check
  const hankPost = await ask(hank.rmab, K);
  const hankId = rowOf(hank).id;
  accessIds.push(hankId);
  ev.hank = { post: hankPost.status, scan: await runJob(admin, 'plex_library_scan'), recent: await runJob(admin, 'plex_recently_added_check'), row: rowOf(hank), tags: await reqTags(abs, k.itemId), entry: (await popularEntry(hank.rmab, K.asin))?.libraryAccess ?? null };

  // 8. An admin pick on hank's waiting one; select-torrent on erin's denied one
  const pick = { title: 'E2E 624 Pick [M4B]', downloadUrl: 'magnet:?xt=urn:btih:6240624062406240624062406240624062406240&dn=E2E%20624', size: 1000, seeders: 5, indexer: 'E2E Torrents' };
  const picked = await admin.raw('POST', `/api/admin/requests/${hankId}/approve`, { action: 'approve', selectedTorrent: pick });
  const selected = await admin.raw('POST', `/api/requests/${erinId}/select-torrent`, { torrent: pick });
  ev.step8 = { pick: { status: picked.status, body: await picked.json().catch(() => null), row: rowOf(hank) }, select: { status: selected.status, body: await selected.json().catch(() => null) } };

  // 6. Delete carol's granted access request from the table; bulk delete of frank's is refused
  const filesBefore = shas(k.folder);
  ev.delete = await deleteFromTable(browser, carolRow.id, K.title, carol.name);
  const bulk = await admin.raw('DELETE', `/api/admin/requests/${frankId}?keepLibrary=1`);
  ev.bulkDelete = { status: bulk.status, body: await bulk.json().catch(() => null), row: rowOf(frank) };
  ev.afterDelete = {
    filesSame: JSON.stringify(shas(k.folder)) === JSON.stringify(filesBefore), files: Object.keys(filesBefore).length,
    carolDeleted: psql(`select deleted_at is not null from requests where id = ${sqlStr(carolRow.id)}`),
    alice: requestStatus(k.requestId), itemListed: (await abs.libraryItems(authState().absLibraryId)).some((i) => i.id === k.itemId),
    itemId: psql(`select coalesce(abs_item_id, '') from audiobooks where audible_asin = ${sqlStr(K.asin)}`),
  };

  // 9. alice (has K) reports an issue through the Report Issue route; hank (waiting) sees no Issue Reported badge, dave (granted) does
  const report = await alice.rmab.raw('POST', `/api/audiobooks/${K.asin}/report-issue`, { reason: `E2E 659 ${RUN}`, title: K.title, author: K.author });
  const hankIssue = await popularEntry(hank.rmab, K.asin);
  ev.issue = {
    report: report.status, hankEntry: { libraryAccess: hankIssue?.libraryAccess ?? null, hasReportedIssue: hankIssue?.hasReportedIssue ?? null },
    noAccess: await issueBadge(browser, hank, K, DIR, 'issue-badge-no-access'), withAccess: await issueBadge(browser, dave, K, DIR, 'issue-badge-with-access'),
  };

  // Positive control: alice's normal request for a fixture book reaches fake Prowlarr and the client
  const books = await fakeArr.books();
  const def = {
    name: 'access-requests-624', description: 'One mp3 torrent for book artemis (generated tones).', book: 'artemis',
    indexers: [{ id: 1, name: 'E2E Torrents', protocol: 'torrent', priority: 25 }],
    releases: [{ id: 'good', title: '{{author}} - {{title}} (Unabridged) [MP3 64kbps]', sizeMB: 420, seeders: 60, fixture: 'artemis-mp3' }],
  };
  ev.scenario = (await ctl('/scenario', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ definition: def }) })).status;
  const idx = await admin.get<{ indexers: unknown[]; flagConfigs: unknown[] }>('/api/admin/settings/prowlarr/indexers');
  await admin.raw('PUT', '/api/admin/settings/prowlarr/indexers', { indexers: idx.indexers, flagConfigs: idx.flagConfigs });
  const seqControl = await lastSeq();
  const control = (await alice.rmab.requestBook(books.artemis)).request.id;
  const controlSeen = await waitForAdd(seqControl);
  const controlPrint = await footprint(seqControl);
  ev.control = { requestId: control, status: requestStatus(control), jobs: jobRows([control]), seen: controlSeen, searches: controlPrint.searches.length, adds: controlPrint.adds.length };
  await admin.raw('DELETE', `/api/admin/requests/${control}`);

  // Footprint of the access requests (everything before the control)
  const all = await footprint(seq0);
  const beforeControl = await fakeArr.requests(seq0);
  const accessPrint = {
    searches: beforeControl.filter((r) => r.seq <= seqControl && r.service === 'prowlarr' && r.path === '/api/v1/search').length,
    adds: beforeControl.filter((r) => r.seq <= seqControl && (r.added?.length ?? 0) > 0).length,
  };
  ev.footprint = { accessIds, jobs: jobRows(accessIds), history0, history: historyRows(K.asin), accessPrint, all };
  writeEvidence(`${DIR}/on-result.json`, ev);

  // Checks
  const tag = (u: User) => `req:${u.name}`;
  const before = ev.carolBefore as Awaited<ReturnType<typeof cardAndModal>>;
  const requested = ev.carolRequested as Awaited<ReturnType<typeof cardAndModal>>;
  expect.soft(before.card.text, 'card: Request').toBe('Request');
  expect.soft([before.modal1280.text, before.modal375.text], 'modal: Request Audiobook').toEqual(['Request Audiobook', 'Request Audiobook']);
  expect.soft(carolRow, 'carol: access request waiting').toMatchObject({ status: 'awaiting_approval', accessRequest: true });
  expect.soft(requested.card.text).toBe('Access Requested');
  expect.soft([requested.modal1280.text, requested.modal375.text]).toEqual(['Access Requested', 'Access Requested']);
  expectNoAccessLook(before, 'request');
  expectNoAccessLook(requested, 'requested');
  expect.soft(ev[`${erin.name}Post`], 'erin: 201 waiting access request').toEqual({ status: 201, accessRequest: true, requestStatus: 'awaiting_approval' });
  const p = ev.pillShots as Record<string, boolean>;
  expect.soft(p, 'Access request pill on all three surfaces; on the approval card its own row at 1280, 1024 and 375, the title keeps the row').toEqual({
    dashboardCard: true, cardNoSearch: true, table: true, myRequests1280: true, myRequests375: true,
    approvalPillOwnRow1280: true, approvalTitleFullRow1280: true, approvalPillOwnRow1024: true, approvalTitleFullRow1024: true,
    approvalPillOwnRow375: true, approvalTitleFullRow375: true,
  });
  const offered = ev.offered as { menu1280: string[]; details: { manualImport: number; interactiveSearch: number } };
  expect.soft(offered.menu1280, 'row menu of a waiting access request: Delete Request').toContain('Delete Request');
  const menus = ev.grantedMenus as { flag: unknown; granted: string[]; ordinary: string[] };
  expect.soft(menus.flag, 'precondition: the page knows the Explicit mark setting is on').toBe(true);
  expect.soft(menus.ordinary, 'ordinary available request of K, same table: Mark explicit').toContain('Mark explicit');
  for (const item of ['Add Torrent', 'Manual Search', 'Interactive Search', 'Adjust Search Terms', 'Mark explicit', 'Retry Download', 'Grab Ebook']) {
    expect.soft(menus.granted, `row menu of a granted access request: no ${item}`).not.toContain(item);
  }
  expect.soft(menus.granted, 'row menu of a granted access request: Delete Request').toContain('Delete Request');
  expect.soft(offered.details, 'approval card details window: no Manual Import, no Interactive Search').toEqual({ manualImport: 0, interactiveSearch: 0 });
  expect.soft((ev.webApprove as { status: number; body: { accessGranted?: boolean } }).status).toBe(200);
  expect.soft((ev.webApprove as { body: { accessGranted?: boolean } }).body?.accessGranted, 'web approve: accessGranted').toBe(true);
  expect.soft((ev.tokenApprove as { status: number }).status, 'token approve 200').toBe(200);
  const after = ev.afterApprovals as { carol: { status: string }; frank: { status: string }; tags: string[] };
  expect.soft([after.carol.status, after.frank.status], 'web and token approve: available').toEqual(['available', 'available']);
  expect.soft(after.tags, 'carol and frank tagged on K').toEqual(expect.arrayContaining([tag(carol), tag(frank)]));
  expect.soft([ev.daveBefore, ev.daveAfter], 'dave: Request → In Your Library').toEqual(['Request', 'In Your Library']);
  expect.soft(ev.adminPost, 'admin: granted at once').toEqual({ status: 201, accessRequest: true, requestStatus: 'available' });
  const granted = ev.granted as { dave: { status: string }; daveCard: Awaited<ReturnType<typeof cardAndModal>>; tags: string[] };
  for (const m of [granted.daveCard.modal1280, granted.daveCard.modal375]) expect.soft([m.text, m.badge, m.download], 'granted: In Your Library, badge, Download files').toEqual(['In Your Library', 1, 1]);
  expect.soft([granted.daveCard.card.tone, granted.daveCard.card375.tone], 'granted: emerald').toEqual(['emerald', 'emerald']);
  expect.soft(granted.dave.status).toBe('available');
  expect.soft(granted.tags, 'dave tagged').toContain(tag(dave));
  const d = ev.deny as { status: number; entry: string | null; again: { status: number; body: { error?: string } }; ui: Awaited<ReturnType<typeof cardAndModal>> };
  expect.soft([d.status, d.entry, d.again.status, d.again.body?.error], 'deny → denied, 409 DuplicateRequest').toEqual([200, 'denied', 409, 'DuplicateRequest']);
  expect.soft([d.ui.card.text, d.ui.modal1280.text, d.ui.modal375.text]).toEqual(['Access Denied', 'Access Denied', 'Access Denied']);
  expectNoAccessLook(d.ui, 'denied');
  const h = ev.hank as { row: { status: string; bypass: string }; tags: string[]; entry: string | null };
  expect.soft([h.row.status, h.row.bypass, h.entry], 'hank: still waiting, unmarked').toEqual(['awaiting_approval', '', 'requested']);
  expect.soft(h.tags, 'hank untagged').not.toContain(tag(hank));
  const s8 = ev.step8 as { pick: { status: number; row: { status: string } }; select: { status: number } };
  expect.soft([s8.pick.status, s8.pick.row.status, s8.select.status], 'admin pick 400 (unchanged), select-torrent 409').toEqual([400, 'awaiting_approval', 409]);
  const del = ev.delete as { dialog: string; toast: string; filesKeptReason: string | null };
  expect.soft(del.dialog, 'dialog').toContain('This removes the access request only. The book stays in the library.');
  expect.soft(del.dialog, 'dialog promises no file deletion').not.toContain('Delete files');
  expect.soft(del.toast, 'access request success toast').toBe('Access request deleted. The book stays in the library.');
  expect.soft(del.filesKeptReason, 'server: row only').toBe('it is an access request: the book stays in the library');
  const ad = ev.afterDelete as Record<string, unknown>;
  expect.soft(ad, 'K untouched by the delete').toMatchObject({ filesSame: true, carolDeleted: 't', alice: 'available', itemListed: true, itemId: k.itemId });
  expect.soft((ev.bulkDelete as { status: number }).status, 'bulk delete refused').toBe(409);
  expect.soft((ev.bulkDelete as { row: { status: string } }).row.status, 'frank kept').toBe('available');
  const iss = ev.issue as { report: number; hankEntry: unknown; noAccess: number[]; withAccess: number[] };
  expect.soft([iss.report, iss.hankEntry], 'precondition: issue reported (201), open in hank\'s search JSON').toEqual([201, { libraryAccess: 'requested', hasReportedIssue: true }]);
  expect.soft(iss.noAccess, 'no access (hank): no Issue Reported badge at 1280 and 375').toEqual([0, 0]);
  expect.soft(iss.withAccess, 'access (dave): Issue Reported badge at 1280 and 375').toEqual([1, 1]);
  const c = ev.control as { seen: boolean; searches: number; adds: number; jobs: string };
  expect.soft(c.seen && c.searches > 0 && c.adds > 0 && Number(c.jobs) > 0, `positive control reached fake Prowlarr and the client ${JSON.stringify(c)}`).toBe(true);
  const f = ev.footprint as { jobs: string; history0: string; history: string; accessPrint: { searches: number; adds: number } };
  expect.soft(f.jobs, 'no search, download or import job for any access request').toBe('0');
  expect.soft(f.history, 'download_history for K unchanged').toBe(f.history0);
  expect.soft(f.accessPrint, 'no fake Prowlarr search or client add from the access requests').toEqual({ searches: 0, adds: 0 });
});

/**
 * The pill on the dashboard approval card, the requests table and carol's My Requests; what carol's row
 * menu and the approval card's details window offer (shots).
 */
async function pills(browser: Browser, carol: User) {
  const out: Record<string, boolean> = {};
  const offered: Record<string, unknown> = {};
  const asAdmin = await adminViewer();
  for (const [w, h, dark, label] of [[1280, 900, false, '1280-light'], [1024, 900, false, '1024-light'], [375, 812, true, '375-dark']] as const) {
    const { ctx, page } = await pageFor(browser, asAdmin, K, w, h, dark);
    await page.goto('/admin');
    const card = page.locator('div.relative', { has: page.getByRole('heading', { name: K.title, exact: true }) }).first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.scrollIntoViewIfNeeded();
    if (label === '1280-light') {
      out.dashboardCard = (await card.getByText('Access request', { exact: true }).count()) === 1;
      out.cardNoSearch = (await card.getByRole('button', { name: 'Search', exact: true }).count()) === 0;
    }
    const title = card.getByRole('heading', { name: K.title, exact: true });
    const [t, p] = [await title.boundingBox(), await card.getByText('Access request', { exact: true }).boundingBox()];
    out[`approvalPillOwnRow${w}`] = !!t && !!p && p.y >= t.y + t.height - 1;
    // The title keeps the first row: all of it but the 28 px details button and its gap (a long title still truncates)
    out[`approvalTitleFullRow${w}`] = await title.evaluate((e) => e.parentElement!.clientWidth - e.clientWidth <= 40);
    await shot(page, DIR, `pill-approval-card-${label}`);
    if (label === '1024-light') { await ctx.close(); continue; } // the 3 column grid: the approval card only
    const row = page.locator('tr', { hasText: carol.name }).first();
    await row.scrollIntoViewIfNeeded().catch(() => undefined);
    if (label === '1280-light') out.table = (await row.getByText('Access request', { exact: true }).count()) === 1;
    await shot(page, DIR, `pill-requests-table-${label}`);
    try {
      offered[label === '1280-light' ? 'menu1280' : 'menu375'] = (await rowMenu(page, row)).items;
      await shot(page, DIR, `row-menu-${label}`);
      await page.keyboard.press('Escape');
    } catch (e) {
      offered[`menu${label}Error`] = (e as Error).message.split('\n')[0];
    }
    if (label === '1280-light') {
      await page.goto('/admin');
      await card.getByRole('button', { name: 'View book details' }).click();
      await expect(page.locator('div.sticky.bottom-0').last()).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(500);
      offered.details = { manualImport: await page.locator('[title="Manual Import"]').count(), interactiveSearch: await page.locator('[title="Interactive Search"]').count() };
      await shot(page, DIR, 'approval-details-1280-light');
    }
    await ctx.close();
  }
  for (const [w, h, dark, label] of [[1280, 900, false, '1280'], [375, 812, true, '375']] as const) {
    const { ctx, page } = await pageFor(browser, carol.v, K, w, h, dark);
    await page.goto('/requests');
    const pill = page.getByTestId('request-card-badges').getByText('Access request', { exact: true }).first();
    await expect(pill).toBeVisible({ timeout: 30_000 });
    out[`myRequests${label}`] = await pill.isVisible();
    await shot(page, DIR, `pill-my-requests-${label}-${dark ? 'dark' : 'light'}`);
    await ctx.close();
  }
  return { pillShots: out, offered };
}

/** Delete one request from the dashboard's requests table: the dialog text (shots), the toast, the API answer. */
async function deleteFromTable(browser: Browser, requestId: string, title: string, owner: string) {
  const asAdmin = await adminViewer();
  const out: { dialog: string; toast: string; filesKeptReason: string | null } = { dialog: '', toast: '', filesKeptReason: null };
  for (const [w, h, dark, label] of [[375, 812, true, '375-dark'], [1280, 900, false, '1280-light']] as const) {
    const { ctx, page } = await pageFor(browser, asAdmin, K, w, h, dark);
    await page.goto('/admin');
    const row = page.locator('tr', { hasText: owner }).filter({ hasText: title }).first();
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.scrollIntoViewIfNeeded();
    await row.getByTitle('Actions').click();
    await page.getByRole('button', { name: 'Delete Request' }).or(page.getByRole('menuitem', { name: 'Delete Request' })).first().click();
    const dialog = page.getByRole('dialog').or(page.locator('[role="alertdialog"]')).first();
    await expect(dialog).toBeVisible();
    out.dialog = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
    await shot(page, DIR, `delete-dialog-${label}`);
    if (label === '1280-light') {
      const resP = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes(`/api/admin/requests/${requestId}`));
      await dialog.getByRole('button', { name: 'Delete' }).click();
      out.filesKeptReason = (await (await resP).json().catch(() => null))?.details?.filesKeptReason ?? null;
      const toast = page.locator('div.fixed.top-4.right-4 > div').first();
      await expect(toast).toBeVisible({ timeout: 15_000 });
      out.toast = (await toast.innerText()).trim();
      await shot(page, DIR, 'delete-toast-1280-light');
    }
    await ctx.close();
  }
  return out;
}

/** The control's download reached the fake client (an add recorded after `since`). */
const waitForAdd = (since: number) =>
  waitFor('positive control: an add on the fake client', async () => (await footprint(since)).adds.length > 0, { timeoutMs: 300_000, intervalMs: 3_000 }).catch(() => false);

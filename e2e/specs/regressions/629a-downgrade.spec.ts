/**
 * Component: E2E regression #629a across a downgrade to 1.3.0 and back (imports waiting on audiobook-organize)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: `--upgrade-from 1.3.0 --downgrade-to 1.3.0 --upgrade-specs 629a-downgrade` (default flags
 * otherwise: the five books are seeded fake ASINs `B0E2E629DA`-`DE`, no lookup, no made-up request
 * title; D's files are fake qBittorrent's martian-mp3 fixture). Exec bridge required. run.mjs runs
 * this file four times on the same volumes (E2E_PHASE): upgrade-seed (1.3.0), upgrade-verify
 * (branch), downgrade (1.3.0), reupgrade (branch). Merging on, tagging and renaming off. State in
 * configuration `e2e.629a.downgrade`. Values are read first, then checked with expect.soft.
 *   upgrade-seed: every request, book and download row: A, B, C `failed` (manual import recycles
 *     them); D `downloading` + a selected download row for a finished fake-qBittorrent torrent; E
 *     `awaiting_import` + a selected `direct` download row whose stored path is a generated folder.
 *     A and B are ~12.5 min MP3 (a held merge is still running), C and E short. retry_failed_imports
 *     has run once before E exists, so no startup catch-up imports E.
 *   upgrade-verify: every merge held. A and B manual-imported into their named requests (2 held),
 *     C manual-imported (waits, `processing`), D's monitor_download added to audiobook-jobs (D waits
 *     at `downloading` 100), E queued by retry_failed_imports (waits, `awaiting_import`). Expected:
 *     2 active and 3 waiting on audiobook-organize. The holds are NOT released: run.mjs stops this
 *     container next, so A and B are cut mid-import and left active (the watcher is stopped).
 *     run.mjs checks that seed → verify adds no requests, audiobooks or download_history rows.
 *   downgrade (1.3.0): after 90 s A-C still `processing`, D `downloading` 100, the five jobs on
 *     audiobook-organize unchanged, nothing in the library. Shot `629a/stuck-card-1280-light` (the
 *     admin's /requests). The two safe ways out: retry_failed_imports imports E on 1.3.0; C deleted
 *     (no download record: its folder stays) and its folder manual-imported again → delivered. The
 *     only row this phase adds is that re-import's request (+1 request, 0 books, 0 download rows).
 *   reupgrade (branch): A and B rerun once (one `Job organize-<row> stalled` line each) and are
 *     delivered; D imported once; E's waiting job refused (`already imported`), C's refused (deleted);
 *     every verify-era job `completed` on audiobook-organize, none left open; one library folder each,
 *     one m4b for A, B, C, E (D: its audio, martian-mp3's two tracks are not merged); per book across
 *     the phase logs `Organizing:` A 2, B 2 (cut + rerun), C
 *     1, D 1, E 1, and one `completed successfully` per delivered request (none for the deleted C).
 *     No rows added.
 * Fails on main as the branch: no audiobook-organize jobs at all (imports run on audiobook-jobs).
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, loginAdminUi, snap, stackLogsSync, writeEvidence, Rmab } from '../../lib/harness';
import { heldPids, holdAllMerges, stopHoldingMerges } from './216-merge-hold';
import { loadScenario, seedTakeover, takeoverScenario } from './423-helpers';
import { setConfig } from './library-delete-helpers';
import { psql, q, seedBook, sh, sqlStr } from './434-helpers';
import {
  APP_JOB_OPTS, DELIVERED, MAIN_QUEUE, ORGANIZE_QUEUE, addBullJob, bullJobs, copyBook, genMp3, importLineCounts, libraryCopies, logLines,
  openOrganizeJobs, organizeBullId, organizeRows, redis, requestStatus, sampleQueue, sampleUntil, seededRequest, waitDelivered,
  type LibraryCopy, type OrganizeRow, type QueueSample,
} from './629a-helpers';

const phase = process.env.E2E_PHASE ?? '';
const PHASES = ['upgrade-seed', 'upgrade-verify', 'downgrade', 'reupgrade'];
const STATE_KEY = 'e2e.629a.downgrade';
const DIR = '629a-downgrade';
const ROOT = '/downloads/e2e-629a/downgrade'; // fixed: every phase names the same folders
const SETTINGS = { chapter_merging_enabled: 'true', metadata_tagging_enabled: 'false', file_rename_enabled: 'false' } as const;
const RELEASE_D = 'd629a';
const BOOKS = {
  a: { asin: 'B0E2E629DA', title: 'E2E Downgrade 629a Alpha' },
  b: { asin: 'B0E2E629DB', title: 'E2E Downgrade 629a Bravo' },
  c: { asin: 'B0E2E629DC', title: 'E2E Downgrade 629a Charlie' },
  d: { asin: 'B0E2E629DD', title: 'E2E Downgrade 629a Delta' },
  e: { asin: 'B0E2E629DE', title: 'E2E Downgrade 629a Echo' },
} as const;
type Key = keyof typeof BOOKS;
const KEYS = Object.keys(BOOKS) as Key[];

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.skip(!PHASES.includes(phase), '629a-downgrade only runs via run.mjs --upgrade-from --downgrade-to --upgrade-specs');

interface Seeded {
  audiobookId: string;
  requestId: string;
  folder: string;
}
interface State {
  books: Record<Key, Seeded>;
  dHistoryId: string;
  dHash: string;
  /** Setting values before the seed (null: no row). */
  settings: Record<string, string | null>;
  /** Written by upgrade-verify: each request's import row and the open import jobs at the end. */
  rowIds?: Partial<Record<Key, string>>;
  openJobs?: { id: string; state: string }[];
  /** Written by downgrade: C's request after delete + re-import on 1.3.0. */
  c2RequestId?: string;
  /** Import log lines of the verify and downgrade containers (the runner cannot read run.mjs's saved phase logs). */
  phaseLogs?: Record<string, string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const getConfig = (key: string): string | null =>
  psql(`select count(*) from configuration where key = ${sqlStr(key)}`) === '0' ? null : psql(`select value from configuration where key = ${sqlStr(key)}`);
const loadState = (): State => JSON.parse(psql(`select value from configuration where key = ${sqlStr(STATE_KEY)}`));
const saveState = (s: State) => setConfig(STATE_KEY, JSON.stringify(s));
const counts = () => Object.fromEntries(['requests', 'audiobooks', 'download_history'].map((t) => [t, Number(psql(`select count(*) from ${t}`))]));
const progressOf = (id: string) => Number(psql(`select progress from requests where id = ${sqlStr(id)}`));
const statuses = (books: Record<Key, Seeded>) => Object.fromEntries(KEYS.map((k) => [k, requestStatus(books[k].requestId)])) as Record<Key, string>;
const library = () => Object.fromEntries(KEYS.map((k) => [k, libraryCopies(BOOKS[k].asin)])) as Record<Key, LibraryCopy[]>;
const lastRun = (type: string) => psql(`select coalesce(last_run::text, '') from scheduled_jobs where type = ${sqlStr(type)} limit 1`);
/** On 1.3.0: every request's status and progress, and every jobs row of the five requests (C's re-import included). */
const onRelease = () => ({
  requests: psql(`select json_agg(json_build_object('id', id, 'status', status, 'progress', progress, 'deleted', deleted_at is not null) order by created_at)::text from requests where audiobook_id in (select id from audiobooks where audible_asin like 'B0E2E629D%')`),
  jobs: psql(`select json_agg(json_build_object('id', id, 'request', request_id, 'type', type, 'status', status, 'bullJobId', bull_job_id) order by created_at)::text from jobs where request_id in (select r.id from requests r join audiobooks a on a.id = r.audiobook_id where a.audible_asin like 'B0E2E629D%')`),
});
/** The newest import row of a request, or undefined. */
const newestRow = (requestId: string): OrganizeRow | undefined => organizeRows(`request_id = ${sqlStr(requestId)}`).at(-1);
/** Keep this phase's rmab import lines (`Organizing:`, `completed successfully`) in the state for the reupgrade counts. */
const keepPhaseLog = (name: string) => {
  try {
    const lines = stackLogsSync('rmab').split('\n').filter((l) => l.includes('Organizing: ') || l.includes('completed successfully'));
    const s = loadState();
    saveState({ ...s, phaseLogs: { ...(s.phaseLogs || {}), [name]: lines.join('\n') } });
  } catch (error) {
    console.log(`could not keep the ${name} import lines: ${String(error)}`); // the reupgrade check then reports the missing phase
  }
};

async function poll<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number, intervalMs = 2_000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch { /* retry */ }
    if (Date.now() > end) return null;
    await sleep(intervalMs);
  }
}

test('629a downgrade: imports waiting on audiobook-organize across 1.3.0 and back', async ({ browser }) => {
  test.setTimeout(35 * 60_000);
  const out: Record<string, unknown> = { phase, image: process.env.E2E_RMAB_IMAGE || '' };
  const save = () => writeEvidence(`${DIR}/${phase}.json`, out);
  const rmab = await Rmab.loginAdmin();

  if (phase === 'upgrade-seed') {
    try {
      const settings = Object.fromEntries(Object.keys(SETTINGS).map((k) => [k, getConfig(k)]));
      for (const [k, v] of Object.entries(SETTINGS)) setConfig(k, v);
      // The startup catch-up of retry_failed_imports must be behind us before E exists
      if (!(await poll(() => lastRun('retry_failed_imports'), 60_000))) await rmab.triggerScheduledJob('retry_failed_imports');
      out.retryLastRun = await poll(() => lastRun('retry_failed_imports'), 60_000);

      const folder = (k: Key) => `${ROOT}/${k}/${BOOKS[k].title}`;
      genMp3(folder('a'));
      copyBook(folder('a'), folder('b'));
      genMp3(folder('c'), [5, 6, 7], 6294); // three files: the organizer merges from 3 up
      genMp3(folder('e'), [5, 6, 7], 6295);
      const books = {} as Record<Key, Seeded>;
      for (const k of ['a', 'b', 'c'] as const) {
        const audiobookId = seedBook(BOOKS[k].asin, BOOKS[k].title);
        books[k] = { audiobookId, requestId: seededRequest(audiobookId, 'failed'), folder: folder(k) };
      }

      // D: a finished torrent in fake qBittorrent and its selected download row, request downloading
      await loadScenario(takeoverScenario('e2e-629a-downgrade', { [RELEASE_D]: 'martian' }));
      const torrent = await seedTakeover(RELEASE_D, 600);
      const dBook = seedBook(BOOKS.d.asin, BOOKS.d.title);
      const dRequest = seededRequest(dBook, 'downloading', 0);
      const dHistoryId = psql(
        `insert into download_history (id, request_id, indexer_name, indexer_id, torrent_name, torrent_hash, selected, download_client, download_client_id, download_status, started_at, created_at)
         values (gen_random_uuid(), ${sqlStr(dRequest)}, 'E2E Torrents', 1, ${sqlStr(torrent.name)}, ${sqlStr(torrent.hash)}, true, 'qbittorrent', ${sqlStr(torrent.hash)}, 'downloading', now(), now()) returning id`
      ).split('\n')[0];
      books.d = { audiobookId: dBook, requestId: dRequest, folder: torrent.contentPath };

      // E: awaiting import, its download stored with the folder's path (no client to ask)
      const eBook = seedBook(BOOKS.e.asin, BOOKS.e.title);
      const eRequest = seededRequest(eBook, 'awaiting_import', 100);
      psql(
        `insert into download_history (id, request_id, indexer_name, torrent_name, selected, download_client, download_status, download_path, completed_at, created_at)
         values (gen_random_uuid(), ${sqlStr(eRequest)}, 'E2E Direct', ${sqlStr(BOOKS.e.title)}, true, 'direct', 'completed', ${sqlStr(folder('e'))}, now(), now())`
      );
      books.e = { audiobookId: eBook, requestId: eRequest, folder: folder('e') };

      const state: State = { books, dHistoryId, dHash: torrent.hash, settings };
      saveState(state);
      out.state = state;
      out.torrent = torrent;
      out.statuses = statuses(books);
      out.organizeKeysOnRelease = redis('EXISTS', `bull:${ORGANIZE_QUEUE}:id`, `bull:${ORGANIZE_QUEUE}:wait`, `bull:${ORGANIZE_QUEUE}:active`);
    } finally {
      save();
    }
    expect(out.retryLastRun, 'retry_failed_imports ran before E was seeded').toBeTruthy();
    expect(out.statuses, 'seeded statuses').toEqual({ a: 'failed', b: 'failed', c: 'failed', d: 'downloading', e: 'awaiting_import' });
    expect(out.organizeKeysOnRelease, 'the release has no audiobook-organize queue').toBe('0');
    return;
  }

  const state = loadState();
  const { books } = state;
  const ids = (k: Key) => books[k].requestId;

  if (phase === 'upgrade-verify') {
    const samples: QueueSample[] = [];
    const rowsWhere = `request_id in (${KEYS.map((k) => sqlStr(ids(k))).join(',')})`;
    try {
      out.countsBefore = counts();
      holdAllMerges(1_800);
      const imports: Record<string, { status: number; body: unknown }> = {};
      const manual = async (k: 'a' | 'b' | 'c') => {
        const res = await rmab.raw('POST', '/api/admin/manual-import', { requestId: ids(k), folderPath: books[k].folder, cleanupSource: false });
        imports[k] = { status: res.status, body: await res.json().catch(() => ({})) };
      };
      await manual('a');
      await manual('b');
      out.imports = imports;
      out.twoHeld = await sampleUntil(samples, rowsWhere, (s) => s.heldConcat >= 2, { timeoutMs: 5 * 60_000, what: 'A and B held in their merge' });
      await manual('c');
      // D: the monitor finds the finished torrent and queues its import
      out.dMonitorJob = addBullJob(MAIN_QUEUE, 'monitor_download', {
        requestId: ids('d'), downloadHistoryId: state.dHistoryId, downloadClientId: state.dHash, downloadClient: 'qbittorrent',
      }, { ...APP_JOB_OPTS, priority: 5 });
      out.dQueued = await poll(() => newestRow(ids('d')), 120_000);
      // E: queued by the scheduled retry
      await rmab.triggerScheduledJob('retry_failed_imports');
      out.eQueued = await poll(() => newestRow(ids('e')), 120_000);
      out.settled = await sampleUntil(samples, rowsWhere, (s) => s.active === 2 && s.waiting === 3, { timeoutMs: 60_000, what: '2 active and 3 waiting' })
        .catch((e: Error) => e.message);
      await sleep(5_000); // still the same a few seconds later
      out.final = sampleQueue(rowsWhere);
      out.statuses = statuses(books);
      out.dProgress = progressOf(ids('d'));
      out.rows = Object.fromEntries(KEYS.map((k) => [k, organizeRows(`request_id = ${sqlStr(ids(k))}`)]));
      out.openJobs = openOrganizeJobs();
      out.heldPids = heldPids();
      out.countsAfter = counts();
      saveState({ ...state, rowIds: Object.fromEntries(KEYS.map((k) => [k, newestRow(ids(k))?.id ?? ''])), openJobs: out.openJobs as State['openJobs'] });
      out.samples = samples;
    } finally {
      stopHoldingMerges(); // the held merges stay stopped: run.mjs stops this container next
      keepPhaseLog('upgrade-verify');
      save();
    }
    const rows = out.rows as Record<Key, OrganizeRow[]>;
    const final = out.final as QueueSample;
    expect.soft(Object.values(out.imports as object).map((i) => i.status), 'A, B, C manual imports accepted').toEqual([200, 200, 200]);
    expect.soft(typeof out.settled, 'reached 2 active and 3 waiting').toBe('object');
    expect.soft([final.active, final.waiting], 'audiobook-organize: 2 active, 3 waiting').toEqual([2, 3]);
    expect.soft(final.heldConcat, 'two merges held').toBe(2);
    expect.soft(out.statuses, 'waiting statuses').toEqual({ a: 'processing', b: 'processing', c: 'processing', d: 'downloading', e: 'awaiting_import' });
    expect.soft(out.dProgress, 'D at 100 %').toBe(100);
    for (const k of KEYS) {
      expect.soft(rows[k].length, `${k}: one import row`).toBe(1);
      expect.soft(rows[k][0]?.bullJobId, `${k}: its row holds organize-<row id>`).toBe(organizeBullId(rows[k][0]?.id ?? ''));
    }
    expect.soft((out.openJobs as { state: string }[]).map((j) => j.state).sort(), 'open jobs').toEqual(['active', 'active', 'waiting', 'waiting', 'waiting']);
    expect.soft(out.countsAfter, 'verify added no rows').toEqual(out.countsBefore);
    return;
  }

  if (phase === 'downgrade') {
    try {
      out.countsBefore = counts();
      await sleep(90_000);
      out.after90s = { statuses: statuses(books), dProgress: progressOf(ids('d')), openJobs: openOrganizeJobs(), library: library(), onRelease: onRelease() };
      save();

      // What a user sees while a book waits on 1.3.0
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, colorScheme: 'light' });
      try {
        const page = await context.newPage();
        await loginAdminUi(page);
        await page.goto('/requests');
        await page.getByText(BOOKS.c.title).first().waitFor({ timeout: 30_000 });
        await page.waitForTimeout(500);
        await snap(page, '629a', 'stuck-card-1280-light');
      } finally {
        await context.close();
      }

      // Safe way out 1: 1.3.0's own retry imports E (it reads awaiting_import, queues on audiobook-jobs)
      await rmab.triggerScheduledJob('retry_failed_imports');
      out.eDelivered = await waitDelivered([ids('e')], 5 * 60_000);
      // Safe way out 2: a folder import is deleted (its folder stays) and imported again
      const del = await rmab.raw('DELETE', `/api/admin/requests/${ids('c')}`);
      out.cDelete = { status: del.status, body: await del.json().catch(() => ({})) };
      out.cFolderKept = sh(`[ -d ${q(books.c.folder)} ] && echo yes || echo no`).trim();
      const re = await rmab.raw('POST', '/api/admin/manual-import', { audiobookId: books.c.audiobookId, folderPath: books.c.folder, cleanupSource: false });
      const reBody = await re.json().catch(() => ({}));
      out.cReimport = { status: re.status, body: reBody };
      const c2 = String(reBody.requestId || '');
      out.c2Delivered = c2 ? await waitDelivered([c2], 5 * 60_000) : {};
      if (c2) saveState({ ...state, c2RequestId: c2 });
      out.end = { statuses: statuses(books), openJobs: openOrganizeJobs(), library: library(), onRelease: onRelease() };
      out.countsAfter = counts();
    } finally {
      keepPhaseLog('downgrade');
      save();
    }
    const after90s = out.after90s as { statuses: Record<Key, string>; dProgress: number; openJobs: unknown; library: Record<Key, LibraryCopy[]> };
    const end = out.end as { openJobs: unknown; library: Record<Key, LibraryCopy[]> };
    expect.soft([after90s.statuses.a, after90s.statuses.b, after90s.statuses.c], 'A-C still processing on 1.3.0').toEqual(['processing', 'processing', 'processing']);
    expect.soft([after90s.statuses.d, after90s.dProgress], 'D still downloading 100').toEqual(['downloading', 100]);
    expect.soft(after90s.openJobs, 'nothing on audiobook-organize moved').toEqual(state.openJobs);
    for (const k of ['a', 'b', 'c', 'd'] as const) expect.soft(after90s.library[k], `${k}: not imported on 1.3.0`).toEqual([]);
    expect.soft(Object.values(out.eDelivered as object), 'E imported by 1.3.0 retry_failed_imports').toEqual([expect.stringMatching(/^(downloaded|available)$/)]);
    expect.soft((out.cDelete as { status: number }).status, 'C deleted').toBe(200);
    expect.soft(out.cFolderKept, "C's folder kept by the delete").toBe('yes');
    expect.soft((out.cReimport as { status: number }).status, 'C re-imported').toBe(200);
    expect.soft(Object.values(out.c2Delivered as object), 'C delivered on 1.3.0').toEqual([expect.stringMatching(/^(downloaded|available)$/)]);
    expect.soft(end.openJobs, 'audiobook-organize still untouched at the end').toEqual(state.openJobs);
    expect.soft(end.library.c.length + end.library.e.length, 'one copy each of C and E').toBe(2);
    const before = out.countsBefore as Record<string, number>;
    expect.soft(out.countsAfter, "only the re-import's request was added").toEqual({ ...before, requests: before.requests + 1 });
    return;
  }

  // reupgrade
  const rowIds = state.rowIds ?? {};
  const delivered = (['a', 'b', 'd'] as const).map(ids);
  try {
    out.countsBefore = counts();
    out.delivered = await waitDelivered(delivered, 20 * 60_000);
    // The two refused jobs and the completed events of the others reach their rows
    out.rowsSettled = await poll(() => psql(`select count(*) from jobs where id in (${Object.values(rowIds).map((v) => sqlStr(v ?? '')).join(',')}) and status not in ('completed', 'failed', 'cancelled')`) === '0', 120_000);
    out.phaseLogNames = Object.keys(loadState().phaseLogs || {});
    const logs = [...Object.values(loadState().phaseLogs || {}), stackLogsSync('rmab')].join('\n');
    out.dFiles = sh(`find /media/audiobooks -path '*B0E2E629DD*' -type f | sort`).split('\n').filter(Boolean);
    const requestFor = (k: Key) => (k === 'c' ? state.c2RequestId ?? '' : ids(k));
    out.lines = Object.fromEntries(KEYS.map((k) => [k, importLineCounts(logs, requestFor(k), BOOKS[k].title)]));
    out.oldCCompleted = importLineCounts(logs, ids('c'), BOOKS.c.title).completed;
    out.stalled = Object.fromEntries(KEYS.map((k) => [k, logLines(`Job ${organizeBullId(rowIds[k] ?? '')} stalled`).length]));
    out.refusedE = logLines(`Request ${ids('e')} is already imported`);
    out.refusedC = logLines(`Request ${ids('c')} is cancelled or deleted, not importing`);
    out.jobs = Object.fromEntries(KEYS.map((k) => {
      const job = bullJobs(ORGANIZE_QUEUE).find((j) => j.id === organizeBullId(rowIds[k] ?? ''));
      return [k, job ? { state: job.state, attemptsMade: job.attemptsMade } : null];
    }));
    out.openJobs = openOrganizeJobs();
    out.mainQueueOrganize = bullJobs(MAIN_QUEUE, ['waiting', 'active', 'delayed', 'paused']).filter((j) => j.name === 'organize_files');
    out.statuses = statuses(books);
    out.library = library();
    out.countsAfter = counts();
  } finally {
    for (const [k, v] of Object.entries(state.settings)) if (v !== null) setConfig(k, v); // no delete: a later phase must not shrink a table
    save();
  }
  const lines = out.lines as Record<Key, { started: number; completed: number }>;
  const lib = out.library as Record<Key, LibraryCopy[]>;
  expect.soft(Object.values(out.delivered as object).every((s) => DELIVERED.includes(s)), 'A, B, D delivered after the re-upgrade').toBe(true);
  expect.soft(out.rowsSettled, 'every verify-era import row finished').toBe(true);
  expect.soft(Object.fromEntries(KEYS.map((k) => [k, lines[k].started])), 'Organizing: lines per book across the phases').toEqual({ a: 2, b: 2, c: 1, d: 1, e: 1 });
  expect.soft(Object.fromEntries(KEYS.map((k) => [k, lines[k].completed])), 'one completed import per delivered request').toEqual({ a: 1, b: 1, c: 1, d: 1, e: 1 });
  expect.soft(out.oldCCompleted, 'the deleted C request was never imported').toBe(0);
  expect.soft(out.stalled, 'A and B rerun once through the stall check; C, D, E never cut').toEqual({ a: 1, b: 1, c: 0, d: 0, e: 0 });
  expect.soft((out.refusedE as string[]).length, "E's waiting job refused: already imported on 1.3.0").toBe(1);
  expect.soft((out.refusedC as string[]).length, "C's waiting job refused: deleted on 1.3.0").toBe(1);
  for (const k of KEYS) expect.soft((out.jobs as Record<Key, { state: string } | null>)[k]?.state, `${k}: its job completed on audiobook-organize`).toBe('completed');
  expect.soft(out.openJobs, 'nothing left open on audiobook-organize').toEqual([]);
  expect.soft(out.mainQueueOrganize, 'no organize_files job on audiobook-jobs').toEqual([]);
  expect.soft(out.phaseLogNames, 'verify and downgrade import lines kept').toEqual(['upgrade-verify', 'downgrade']);
  for (const k of KEYS) expect.soft(lib[k].length, `${k}: one library folder`).toBe(1);
  // D's files are fake qBittorrent's two-track martian-mp3 fixture: under 3 files the organizer copies them, no m4b
  for (const k of ['a', 'b', 'c', 'e'] as const) expect.soft(lib[k][0]?.m4b.length, `${k}: one m4b`).toBe(1);
  expect.soft((out.dFiles as string[]).filter((f) => /\.(mp3|m4b|m4a)$/.test(f)).length, 'd: its audio in the library').toBeGreaterThan(0);
  expect.soft(out.countsAfter, 'the re-upgrade added no rows').toEqual(out.countsBefore);
});

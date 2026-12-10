/**
 * Component: E2E regression #629a (imports run on a queue of their own, two at a time)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: default (not --offline-fixtures: the user request is martian, a real title RMAB's own
 * lookup must find; the six bulk books are seeded fake ASINs, so no lookup). Exec bridge required.
 * Own stack: run it alone (`--specs 629a-organize-cap`) or with `--isolate-specs`; it requests
 * martian and holds every merge ffmpeg it sees.
 *
 * Six seeded books (each a generated ~12.5 min 3-chapter MP3 folder) are bulk-imported in one
 * execute call, chapter merging on, tagging and renaming off, while a watcher SIGSTOPs every merge
 * ffmpeg (216-merge-hold.ts holdAllMerges). Every second the spec samples the held and running
 * concat ffmpegs, `LLEN bull:audiobook-organize:active` / `:wait`, and the import rows reading
 * `active`. Expected: two imports run (held) and four wait, never more than two at once. While both
 * slots are held, a request for martian (fake Prowlarr: no releases) gets its `search_indexers` and
 * `send_notification` jobs completed: other job types are not held up. The holds are then released
 * one at a time, and each release lets exactly the next import start (two held again), until all six
 * have run. At the end: all six delivered, one completed import row per request holding
 * `organize-<row id>`, one library folder with one m4b per book, no organize_files job left on
 * `audiobook-jobs`, no repeatable on `audiobook-organize`. Values are read first and checked with
 * expect.soft, so a failing image still records every outcome (`629a/organize-cap.json`).
 * Fails on main: all six merges are held at once, `bull:audiobook-organize:*` stays empty, and the
 * rows hold numeric Bull ids.
 *
 * Left as test.fixme for the second commit (findQueuedImport, priority 9): the duplicate-import
 * cases, the refused manual and bulk imports, and the priority proof (bottom of this file).
 */

import { test, expect } from '@playwright/test';
import { ctl, execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, writeEvidence, Rmab } from '../../lib/harness';
import { heldPids, holdAllMerges, release, releaseAllHeld, stopHoldingMerges } from './216-merge-hold';
import { cleanup, eventsSince, markJobs, psql, q, seedBook, sh, sqlStr, withSettings } from './434-helpers';
import {
  DELIVERED, MAIN_QUEUE, ORGANIZE_CAP, ORGANIZE_QUEUE, bullJobs, copyBook, genMp3, libraryCopies, organizeBullId, organizeRows, redis,
  requestStatus, rootFor, sampleQueue, sampleUntil, type BullJobInfo, type LibraryCopy, type OrganizeRow, type QueueSample,
} from './629a-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.describe.configure({ mode: 'default' });

const ROOT = rootFor('cap');
const BOOKS = [1, 2, 3, 4, 5, 6].map((n) => ({ asin: `B0E2E629A${n}`, title: `E2E Import Cap 629a ${n}` }));
const SETTINGS = { chapter_merging_enabled: 'true', metadata_tagging_enabled: 'false', file_rename_enabled: 'false' } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let userRequestId = '';

test.afterAll(() => {
  try {
    releaseAllHeld();
  } catch {
    /* best effort */
  }
  sh(`rm -rf ${q(ROOT)} /tmp/e2e-ffpids /tmp/e2e-hold-all.sh`);
  cleanup(BOOKS.map((b) => b.asin));
  if (userRequestId) {
    const id = sqlStr(userRequestId);
    psql(`begin;
      delete from job_events where job_id in (select id from jobs where request_id = ${id});
      delete from jobs where request_id = ${id};
      delete from download_history where request_id = ${id};
      delete from requests where id = ${id};
      commit;`);
  }
});

const jobStatus = (requestId: string, type: string) =>
  psql(`select coalesce(string_agg(status, ',' order by created_at), '') from jobs where request_id = ${sqlStr(requestId)} and type = ${sqlStr(type)}`);
/**
 * The request's jobs of `type` whose Bull job is `completed` on audiobook-jobs. The row alone cannot
 * tell: a job that ends before addJob writes its Bull id back keeps its row `pending` (the add-then-write
 * race every non-import type still has; a send_notification finishes in milliseconds and hits it).
 */
const bullCompleted = (requestId: string, type: string): string[] =>
  psql(`select coalesce(string_agg(bull_job_id, ',' order by created_at), '') from jobs where request_id = ${sqlStr(requestId)} and type = ${sqlStr(type)} and bull_job_id is not null`)
    .split(',')
    .filter((id) => id && redis('ZSCORE', `bull:${MAIN_QUEUE}:completed`, id) !== '');

interface BulkResult {
  folderPath: string;
  asin: string;
  success: boolean;
  requestId?: string;
  error?: string;
}
/** A job type's row statuses when it first read `completed`, and the holds at that moment. */
interface OtherDone {
  statuses: string;
  heldConcat: number;
  heldPids: number;
  /** Bull ids of the type's jobs completed on audiobook-jobs at that moment. */
  bullCompleted?: string[];
}
interface Step {
  released: string;
  want: number;
  reached: { ok: boolean; sample?: QueueSample; error?: string };
  heldEver: number;
  after: QueueSample;
}
interface CapOut {
  image: string;
  root: string;
  books: typeof BOOKS;
  execute?: { status: number; results: BulkResult[] };
  requestIds?: string[];
  firstTwoHeld?: QueueSample | string;
  scenario?: { status: number };
  userRequest?: { id: string; status: string };
  otherJobs?: { searchDone?: OtherDone; notifyDone?: OtherDone; final?: Record<string, string> };
  window?: QueueSample[];
  steps?: Step[];
  drained?: QueueSample | string;
  statuses?: Record<string, string>;
  rows?: OrganizeRow[];
  library?: Record<string, LibraryCopy[]>;
  mainQueueOrganize?: BullJobInfo[];
  organizeRepeat?: string;
  mergeErrors?: string[];
  samples?: QueueSample[];
}

test('#629a imports run two at a time on audiobook-organize; other job types are not held up', async () => {
  test.setTimeout(30 * 60_000);
  const out: CapOut = { image: process.env.E2E_RMAB_IMAGE || '', root: ROOT, books: BOOKS };
  const samples: QueueSample[] = [];
  let rowsWhere = 'false';
  try {
    await withSettings(SETTINGS, async () => {
      // Six book folders from one generated source, six seeded books
      const src = `${ROOT}/_src/Long Book`;
      genMp3(src);
      const folders = BOOKS.map((b) => `${ROOT}/bulk/${b.title} [${b.asin}]`);
      folders.forEach((f) => copyBook(src, f));
      BOOKS.forEach((b) => seedBook(b.asin, b.title));
      const rmab = await Rmab.loginAdmin();

      // Every merge is held from here on
      const mark = markJobs();
      holdAllMerges(1_800);
      const res = await rmab.raw('POST', '/api/admin/bulk-import/execute', { imports: BOOKS.map((b, i) => ({ folderPath: folders[i], asin: b.asin })) });
      const body = await res.json().catch(() => ({}));
      const results: BulkResult[] = body.results || [];
      out.execute = { status: res.status, results };
      const requestIds = results.filter((r) => r.success && r.requestId).map((r) => r.requestId as string);
      out.requestIds = requestIds;
      if (requestIds.length === 0) return;
      rowsWhere = `request_id in (${requestIds.map(sqlStr).join(',')})`;

      // Both slots reach their merge (held)
      out.firstTwoHeld = await sampleUntil(samples, rowsWhere, (s) => s.heldConcat >= ORGANIZE_CAP, { timeoutMs: 5 * 60_000, what: 'two held merges' })
        .catch((e) => String(e));

      // Hold window (60 s at least): a user request's search and notification jobs complete meanwhile
      const windowStart = samples.length;
      const book = (await fakeArr.books()).martian;
      const scenario = await ctl('/scenario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'no-releases-629a', book: 'martian', releases: [] } }),
      });
      out.scenario = { status: scenario.status };
      const created = await rmab.requestBook(book);
      userRequestId = created.request.id;
      out.userRequest = { id: userRequestId, status: created.request.status };
      const windowEnd = Date.now() + 60_000;
      const other: NonNullable<CapOut['otherJobs']> = {};
      for (;;) {
        const s = sampleQueue(rowsWhere);
        samples.push(s);
        const search = jobStatus(userRequestId, 'search_indexers');
        const notify = jobStatus(userRequestId, 'send_notification');
        if (!other.searchDone && search.split(',').includes('completed')) other.searchDone = { statuses: search, heldConcat: s.heldConcat, heldPids: heldPids().length };
        if (!other.notifyDone) {
          const done = bullCompleted(userRequestId, 'send_notification');
          if (notify.split(',').includes('completed') || done.length > 0) other.notifyDone = { statuses: notify, bullCompleted: done, heldConcat: s.heldConcat, heldPids: heldPids().length };
        }
        const both = other.searchDone && other.notifyDone;
        if ((both && Date.now() >= windowEnd) || Date.now() >= windowEnd + 120_000) {
          other.final = { search, notify, userRequest: requestStatus(userRequestId) };
          break;
        }
        await sleep(1_000);
      }
      out.otherJobs = other;
      out.window = samples.slice(windowStart);

      // Release the holds one at a time: each release lets exactly the next import start
      out.steps = [];
      for (let k = 0; k < BOOKS.length - ORGANIZE_CAP; k++) {
        const pids = heldPids();
        if (!pids[k]) break;
        release(pids[k]);
        const want = k + ORGANIZE_CAP + 1;
        const reached: Step['reached'] = await sampleUntil(samples, rowsWhere, () => heldPids().length >= want, { timeoutMs: 4 * 60_000, what: `merge ${want} held` })
          .then((s) => ({ ok: true, sample: s }))
          .catch((e) => ({ ok: false, error: String(e) }));
        // Let the new hold settle: its slot is taken, nothing else started
        await sleep(2_000);
        const after = sampleQueue(rowsWhere);
        samples.push(after);
        out.steps.push({ released: pids[k], want, reached, heldEver: heldPids().length, after });
      }
      stopHoldingMerges();
      releaseAllHeld();

      // Drain: everything delivered, the queue empty
      out.drained = await sampleUntil(
        samples,
        rowsWhere,
        (s) => s.active === 0 && s.waiting === 0 && requestIds.every((id) => DELIVERED.includes(requestStatus(id))),
        { timeoutMs: 8 * 60_000, everyMs: 2_000, what: 'all imports delivered' }
      ).catch((e) => String(e));

      out.statuses = Object.fromEntries(requestIds.map((id) => [id, requestStatus(id)]));
      out.rows = organizeRows(rowsWhere);
      out.library = Object.fromEntries(BOOKS.map((b) => [b.asin, libraryCopies(b.asin)]));
      out.mainQueueOrganize = bullJobs(MAIN_QUEUE, ['waiting', 'active', 'delayed', 'paused']).filter((j) => j.name === 'organize_files');
      out.organizeRepeat = redis('ZCARD', `bull:${ORGANIZE_QUEUE}:repeat`);
      out.mergeErrors = eventsSince(mark).filter((e) => /Chapter merge failed|Chapter merging error/.test(e.message)).map((e) => e.message);
    });
  } finally {
    try {
      releaseAllHeld();
    } catch {
      /* best effort; afterAll tries again */
    }
    out.samples = samples;
    writeEvidence('629a/organize-cap.json', out);
  }

  const requestIds: string[] = out.requestIds || [];
  const window: QueueSample[] = out.window || [];
  const max = (k: keyof QueueSample, list = samples) => Math.max(0, ...list.map((s) => s[k] as number));

  expect.soft(out.execute?.status, 'bulk execute answered 200').toBe(200);
  expect.soft(requestIds.length, 'all six bulk imports queued').toBe(BOOKS.length);
  expect.soft(typeof out.firstTwoHeld, 'two merges reached and held').toBe('object');

  // The cap: two run, four wait, never more than two
  expect.soft(window.some((s) => s.heldConcat === 2 && s.active === 2 && s.waiting === 4), 'a hold-window sample with 2 running (held) and 4 waiting on audiobook-organize').toBe(true);
  expect.soft(max('heldConcat', window), 'hold window: at most 2 merges held').toBeLessThanOrEqual(ORGANIZE_CAP);
  expect.soft(max('activeRows', window), 'hold window: at most 2 import rows active').toBeLessThanOrEqual(ORGANIZE_CAP);
  expect.soft(Math.max(0, ...samples.map((s) => s.heldConcat + s.runningConcat)), 'whole run: never more than 2 merge ffmpegs at once').toBeLessThanOrEqual(ORGANIZE_CAP);
  expect.soft(max('active'), 'whole run: never more than 2 active on audiobook-organize').toBeLessThanOrEqual(ORGANIZE_CAP);

  // Other job types are not held up while both slots are held
  expect.soft(out.otherJobs?.searchDone?.heldConcat, "the user request's search_indexers completed while 2 merges were held").toBe(2);
  expect.soft(out.otherJobs?.notifyDone?.heldConcat, "the user request's send_notification completed while 2 merges were held").toBe(2);

  // Each release lets exactly the next import start
  const steps = out.steps || [];
  expect.soft(steps.length, 'four one-at-a-time releases').toBe(BOOKS.length - ORGANIZE_CAP);
  steps.forEach((st, k) => {
    expect.soft(st.reached?.ok, `release ${k + 1}: the next merge started`).toBe(true);
    expect.soft(st.heldEver, `release ${k + 1}: exactly one more merge started`).toBe(k + ORGANIZE_CAP + 1);
    expect.soft(st.after?.heldConcat, `release ${k + 1}: two held again`).toBe(ORGANIZE_CAP);
    expect.soft(st.after?.waiting, `release ${k + 1}: one fewer waiting`).toBe(BOOKS.length - ORGANIZE_CAP - k - 1);
  });

  // End state
  expect.soft(typeof out.drained, 'all imports finished').toBe('object');
  for (const id of requestIds) expect.soft(DELIVERED, `request ${id} delivered`).toContain(out.statuses?.[id]);
  for (const id of requestIds) {
    const rows = (out.rows || []).filter((r) => r.requestId === id);
    expect.soft(rows.map((r) => r.status), `request ${id}: one import row, completed`).toEqual(['completed']);
    expect.soft(rows.map((r) => r.bullJobId), `request ${id}: Bull id organize-<row id>`).toEqual(rows.map((r) => organizeBullId(r.id)));
  }
  for (const b of BOOKS) {
    const copies = out.library?.[b.asin] || [];
    expect.soft(copies.length, `${b.asin}: one library folder`).toBe(1);
    expect.soft(copies[0]?.m4b?.length, `${b.asin}: one merged m4b`).toBe(1);
  }
  expect.soft(out.mainQueueOrganize, 'no organize_files job left on audiobook-jobs').toEqual([]);
  expect.soft(out.organizeRepeat, 'no repeatable job on audiobook-organize').toBe('0');
  expect.soft(out.mergeErrors, 'no merge failed').toEqual([]);
});

/*
 * Second commit (findQueuedImport, the two call sites, priority 9, the manual/bulk refusals).
 * Each runs inside a hold window like the one above: holdAllMerges, bulk-import enough generated
 * books to fill both slots (sampleUntil heldConcat === 2), do the steps, then releaseAllHeld and
 * wait for the queue to drain. Seeded fake ASINs, generated audio, fake clients only.
 */

test.fixme('#629a duplicate imports: retry_failed_imports and the Retry API do not queue a second import', async () => {
  // 1. Seed request X (fake ASIN B0E2E629AX, seedBook) at `awaiting_import`, with a selected
  //    download_history row whose download_path is a generated MP3 folder under ROOT (genMp3, short).
  // 2. With both slots held: rmab.triggerScheduledJob('retry_failed_imports') -> wait for that job's
  //    row `completed`; X has exactly one organize_files row, its job waiting on audiobook-organize
  //    (bullJobs(ORGANIZE_QUEUE, ['waiting']) holds organizeBullId(row)).
  // 3. Trigger it again -> its job_events hold `Import for request <X> is already queued or running,
  //    not queueing another`; still one organize row for X.
  // 4. PATCH /api/requests/<X> { action: 'retry' } -> 409, body.error 'ImportQueued'; still one row.
  // 5. releaseAllHeld; wait X delivered; snapshot shas('/media/audiobooks') (242-helpers).
  // 6. Add one more organize_files job for X straight onto audiobook-organize (organizeRow + addBullJob
  //    with jobId organizeBullId(row)) -> its row ends `completed`, the log has one line starting
  //    `Request <X> is already imported` (match by its start: the code ends it with `(<status>), not
  //    importing again; post-import steps not repeated`), the library sha snapshot is unchanged, X has
  //    one library folder with one m4b.
});

test.fixme('#629a manual and bulk import of a request whose import is queued are refused', async () => {
  // 1. Seed request Y (fake ASIN) at `failed` (failedRequest from 434-helpers) and, with both slots
  //    held, queue its import (manual import of a generated folder) so it waits on audiobook-organize.
  // 2. POST /api/admin/manual-import { audiobookId: Y's book, folderPath, cleanupSource: false } -> 409,
  //    message 'An import for this request is already queued or running'; one organize row for Y.
  // 3. POST /api/admin/bulk-import/execute { imports: [{ folderPath, asin: Y's ASIN }] } -> 200 with
  //    results[0] { success: false, error: 'An import for this book is already queued or running' };
  //    still one organize row for Y.
  // 4. releaseAllHeld; Y delivered once (one library folder, one m4b).
});

test.fixme('#629a priority: a user import queued after a bulk batch runs before the batch waiting', async () => {
  // 1. Both slots held by bulk imports, four more bulk imports waiting (priority 9: bullJobs shows it).
  // 2. A user import for request U (fake ASIN, `processing` request + organizeRow) added straight onto
  //    audiobook-organize at priority 8 with jobId organizeBullId(row) (addBullJob).
  // 3. Release the first hold (release(heldPids()[0])) -> the next merge held is U's: U's row reads
  //    `active` before any of the four waiting bulk rows; bull:audiobook-organize:wait still 4.
  // 4. releaseAllHeld; all delivered, one copy each.
});

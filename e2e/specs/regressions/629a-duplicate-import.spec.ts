/**
 * Component: E2E regression #629a (no second import of a request while one is queued or running)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: default (seeded fake ASINs `B0E2E629F1`/`F2` fillers, `B0E2E629AX` X, `B0E2E629AY` Y; no
 * lookup). Exec bridge required. Own stack: run alone or with `--isolate-specs`; it holds every merge.
 *
 * Both import slots are filled first: two generated ~12.5 min MP3 books bulk-imported with every merge
 * ffmpeg held (216-merge-hold.ts holdAllMerges), so any further import waits on audiobook-organize.
 *   X (`awaiting_import`, a selected `direct` download row with a stored path): retry_failed_imports
 *     queues X's import (waits); a second run logs `Import for request <X> is already queued or
 *     running, not queueing another`; Retry (`PATCH {action:'retry'}`) answers 409 `ImportQueued`.
 *   Y (`failed`, a recyclable status) with its own `organize-<row id>` job waiting on audiobook-organize
 *     (the shape a failed attempt's Bull retry has): manual import answers 409 `An import for this
 *     request is already queued or running`; bulk import of Y's book plus one other book records `An
 *     import for this book is already queued or running` for Y and queues the other.
 * After every refusal: no new `jobs` row for the request, no new job on audiobook-organize, the
 * request's status unchanged. Then the holds are released: every queued import (fillers, X, Y, the
 * other bulk book) finishes once, one library folder with one m4b each. Last, one more import job for
 * the now delivered X is added straight onto audiobook-organize: the claim guard refuses it (`Request
 * <X> is already imported`) and the library is unchanged. Values first, expect.soft;
 * `629a/duplicate-import.json`. Fails on main: every door queues a second import (no 409, no skip line).
 *
 * The priority proof is test.fixme (bottom): it needs the priority-9 fix for bulk import and the retry job.
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, writeEvidence, Rmab } from '../../lib/harness';
import { heldPids, holdAllMerges, release, releaseAllHeld } from './216-merge-hold';
import { cleanup, eventsSince, failedRequest, markJobs, psql, q, seedBook, sh, sqlStr, withSettings } from './434-helpers';
import { newJobsWhere, shas, type JobMark } from './242-helpers';
import {
  APP_JOB_OPTS, DELIVERED, ORGANIZE_QUEUE, addBullJob, bullJobs, copyBook, genMp3, libraryCopies, organizeBullId, organizeRow, organizeRows,
  requestStatus, rootFor, sampleQueue, sampleUntil, seededRequest, waitDelivered, type LibraryCopy, type OrganizeRow, type QueueSample,
} from './629a-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.describe.configure({ mode: 'default' });

const ROOT = rootFor('dup');
const SETTINGS = { chapter_merging_enabled: 'true', metadata_tagging_enabled: 'false', file_rename_enabled: 'false' } as const;
const FILLERS = [1, 2].map((n) => ({ asin: `B0E2E629F${n}`, title: `E2E Import Filler 629a ${n}` }));
const X = { asin: 'B0E2E629AX', title: 'E2E Import Retry 629a X' };
const Y = { asin: 'B0E2E629AY', title: 'E2E Import Refused 629a Y' };
const Z = { asin: 'B0E2E629AZ', title: 'E2E Import Bulk Other 629a Z' };
const ASINS = [...FILLERS, X, Y, Z].map((b) => b.asin);
const PRIORITY_ASINS = ['B0E2E629P1', 'B0E2E629P2', 'B0E2E629P3', 'B0E2E629P4', 'B0E2E629PR', 'B0E2E629PU'];
const SHORT = [30, 31, 32];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.afterAll(() => {
  try {
    releaseAllHeld();
  } catch {
    /* best effort */
  }
  sh(`rm -rf ${q(ROOT)} /tmp/e2e-ffpids /tmp/e2e-hold-all.sh`);
  cleanup([...ASINS, ...PRIORITY_ASINS]);
});

/** What a refusal must leave as it was: the request's rows and status, every job on the import queue. */
interface Snapshot {
  requestRows: number;
  /** Every job on audiobook-organize as `<bull id> <request id>`, sorted. */
  organizeJobs: string[];
  status: string;
}
const snapshot = (requestId: string): Snapshot => ({
  requestRows: Number(psql(`select count(*) from jobs where request_id = ${sqlStr(requestId)}`)),
  organizeJobs: bullJobs(ORGANIZE_QUEUE).map((j) => `${j.id} ${String(j.data.requestId)}`).sort(),
  status: requestStatus(requestId),
});
/** The request's jobs waiting/active/delayed on audiobook-organize: id and state. */
const queuedFor = (requestId: string) =>
  bullJobs(ORGANIZE_QUEUE, ['waiting', 'active', 'delayed', 'paused']).filter((j) => j.data.requestId === requestId).map((j) => ({ id: j.id, state: j.state }));

/** Wait for a retry_failed_imports run started after the mark to log its closing line. */
async function retryRunDone(mark: JobMark, timeoutMs = 120_000): Promise<string[]> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const lines = eventsSince(mark).map((e) => e.message);
    if (lines.some((m) => /^Triggered \d+\/\d+ organize jobs/.test(m))) return lines;
    if (Date.now() > end) throw new Error(`retry_failed_imports did not finish; events: ${JSON.stringify(lines.slice(-10))}`);
    await sleep(2_000);
  }
}

interface Refusal {
  status: number;
  body: unknown;
  before: Snapshot;
  after: Snapshot;
}
interface DupOut {
  image: string;
  root: string;
  fillers?: { status: number; results: unknown[] };
  bothHeld?: QueueSample | string;
  x?: {
    requestId: string;
    firstRun?: { lines: string[]; rows: OrganizeRow[]; queued: { id: string; state: string }[]; status: string } | string;
    secondRun?: { lines: string[]; skipLine: boolean; before: Snapshot; after: Snapshot } | string;
    retry?: Refusal;
  };
  y?: { requestId: string; rowId: string; bullId: string; queued: { id: string; state: string }[]; manual?: Refusal; bulk?: Refusal & { results: { asin: string; success: boolean; error?: string; requestId?: string }[] } };
  drained?: Record<string, string>;
  rows?: Record<string, OrganizeRow[]>;
  library?: Record<string, LibraryCopy[]>;
  claim?: { rowId: string; rowStatus: string; lines: string[]; shasEqual: boolean; xCopies: LibraryCopy[] } | string;
}

test('#629a duplicate imports: the retry job, Retry, manual import and bulk import do not queue a second import', async () => {
  test.setTimeout(30 * 60_000);
  const out: DupOut = { image: process.env.E2E_RMAB_IMAGE || '', root: ROOT };
  const samples: QueueSample[] = [];
  const allIds: Record<string, string> = {};
  try {
    await withSettings(SETTINGS, async () => {
      const src = `${ROOT}/_src/Long Book`;
      genMp3(src);
      const fillerFolders = FILLERS.map((b) => `${ROOT}/bulk/${b.title} [${b.asin}]`);
      fillerFolders.forEach((f) => copyBook(src, f));
      FILLERS.forEach((b) => seedBook(b.asin, b.title));
      const folderOf = (b: { asin: string; title: string }) => `${ROOT}/short/${b.title} [${b.asin}]`;
      genMp3(folderOf(X), SHORT, 701);
      genMp3(folderOf(Y), SHORT, 801);
      genMp3(folderOf(Z), SHORT, 901);
      const xBook = seedBook(X.asin, X.title);
      const yBook = seedBook(Y.asin, Y.title);
      seedBook(Z.asin, Z.title);
      const rmab = await Rmab.loginAdmin();

      // Both slots taken by two held merges
      holdAllMerges(1_800);
      const res = await rmab.raw('POST', '/api/admin/bulk-import/execute', { imports: FILLERS.map((b, i) => ({ folderPath: fillerFolders[i], asin: b.asin })) });
      const body = await res.json().catch(() => ({}));
      out.fillers = { status: res.status, results: body.results || [] };
      (body.results || []).forEach((r: { asin: string; requestId?: string }) => { if (r.requestId) allIds[r.asin] = r.requestId; });
      out.bothHeld = await sampleUntil(samples, 'false', (s) => s.heldConcat >= 2, { timeoutMs: 5 * 60_000, what: 'two held merges' }).catch((e) => String(e));
      if (typeof out.bothHeld === 'string') return;

      // X: retry_failed_imports queues its import; the second run and Retry do not
      const xId = seededRequest(xBook, 'awaiting_import', 100);
      allIds[X.asin] = xId;
      psql(`insert into download_history (id, request_id, indexer_name, torrent_name, selected, download_client, download_status, download_path, completed_at, created_at)
            values (gen_random_uuid(), ${sqlStr(xId)}, 'E2E Direct', ${sqlStr(X.title)}, true, 'direct', 'completed', ${sqlStr(folderOf(X))}, now(), now())`);
      out.x = { requestId: xId };
      const mark1 = markJobs();
      await rmab.triggerScheduledJob('retry_failed_imports');
      out.x.firstRun = await retryRunDone(mark1)
        .then((lines) => ({ lines, rows: organizeRows(`request_id = ${sqlStr(xId)}`), queued: queuedFor(xId), status: requestStatus(xId) }))
        .catch((e) => String(e));

      const before2 = snapshot(xId);
      const mark2 = markJobs();
      await rmab.triggerScheduledJob('retry_failed_imports');
      out.x.secondRun = await retryRunDone(mark2)
        .then((lines) => ({ lines, skipLine: lines.includes(`Import for request ${xId} is already queued or running, not queueing another`), before: before2, after: snapshot(xId) }))
        .catch((e) => String(e));

      const beforeRetry = snapshot(xId);
      const retryRes = await rmab.raw('PATCH', `/api/requests/${xId}`, { action: 'retry' });
      out.x.retry = { status: retryRes.status, body: await retryRes.json().catch(() => null), before: beforeRetry, after: snapshot(xId) };

      // Y: failed, with its own import waiting on audiobook-organize (a failed attempt's Bull retry)
      const yId = failedRequest(yBook);
      allIds[Y.asin] = yId;
      const yPayload = { requestId: yId, audiobookId: yBook, downloadPath: folderOf(Y), cleanupSource: false };
      const yRow = organizeRow(yId, yPayload);
      const yBull = organizeBullId(yRow);
      psql(`update jobs set bull_job_id = ${sqlStr(yBull)} where id = ${sqlStr(yRow)}`);
      addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...yPayload, jobId: yRow }, { ...APP_JOB_OPTS, priority: 8, jobId: yBull });
      out.y = { requestId: yId, rowId: yRow, bullId: yBull, queued: queuedFor(yId) };

      const beforeManual = snapshot(yId);
      const manualRes = await rmab.raw('POST', '/api/admin/manual-import', { audiobookId: yBook, folderPath: folderOf(Y), cleanupSource: false });
      out.y.manual = { status: manualRes.status, body: await manualRes.json().catch(() => null), before: beforeManual, after: snapshot(yId) };

      const beforeBulk = snapshot(yId);
      const bulkRes = await rmab.raw('POST', '/api/admin/bulk-import/execute', { imports: [{ folderPath: folderOf(Y), asin: Y.asin }, { folderPath: folderOf(Z), asin: Z.asin }] });
      const bulkBody = await bulkRes.json().catch(() => null);
      const bulkResults = bulkBody?.results || [];
      bulkResults.forEach((r: { asin: string; requestId?: string }) => { if (r.requestId && r.asin === Z.asin) allIds[Z.asin] = r.requestId; });
      out.y.bulk = { status: bulkRes.status, body: bulkBody, results: bulkResults, before: beforeBulk, after: snapshot(yId) };

      // Release: every queued import runs once
      releaseAllHeld();
      out.drained = await waitDelivered(Object.values(allIds), 10 * 60_000);
      out.rows = Object.fromEntries(Object.entries(allIds).map(([asin, id]) => [asin, organizeRows(`request_id = ${sqlStr(id)}`)]));
      out.library = Object.fromEntries(ASINS.map((a) => [a, libraryCopies(a)]));

      // The claim guard: one more import job for the delivered X is refused, the library unchanged
      if (DELIVERED.includes(requestStatus(xId))) {
        const lib = shas('/media/audiobooks');
        const mark3 = markJobs();
        const payload = { requestId: xId, audiobookId: xBook, downloadPath: folderOf(X), cleanupSource: false };
        const row = organizeRow(xId, payload);
        psql(`update jobs set bull_job_id = ${sqlStr(organizeBullId(row))} where id = ${sqlStr(row)}`);
        addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...payload, jobId: row }, { ...APP_JOB_OPTS, priority: 8, jobId: organizeBullId(row) });
        let rowStatus = '';
        for (let i = 0; i < 60 && !['completed', 'failed'].includes(rowStatus); i++) {
          await sleep(2_000);
          rowStatus = psql(`select status from jobs where id = ${sqlStr(row)}`);
        }
        out.claim = {
          rowId: row,
          rowStatus,
          lines: eventsSince(mark3).map((e) => e.message).filter((m) => m.includes(xId)),
          shasEqual: JSON.stringify(shas('/media/audiobooks')) === JSON.stringify(lib),
          xCopies: libraryCopies(X.asin),
        };
      } else {
        out.claim = `X not delivered (${requestStatus(xId)}), claim step skipped`;
      }
    });
  } finally {
    try {
      releaseAllHeld();
    } catch {
      /* best effort; afterAll tries again */
    }
    writeEvidence('629a/duplicate-import.json', { ...out, samples });
  }

  // `allowedFor`: a request whose new import the call was meant to queue (the other book of the bulk call)
  const noChange = (r: { before: Snapshot; after: Snapshot } | undefined, what: string, allowedFor?: string) => {
    expect.soft(r?.after.requestRows, `${what}: no new jobs row for the request`).toBe(r?.before.requestRows);
    const added = (r?.after.organizeJobs || []).filter((j) => !(r?.before.organizeJobs || []).includes(j));
    expect.soft(added.filter((j) => !allowedFor || !j.endsWith(` ${allowedFor}`)), `${what}: no new job on audiobook-organize`).toEqual([]);
    expect.soft((r?.before.organizeJobs || []).filter((j) => !(r?.after.organizeJobs || []).includes(j)), `${what}: no job left audiobook-organize`).toEqual([]);
    if (allowedFor) expect.soft(added.length, `${what}: exactly one new job, the other book's`).toBe(1);
    expect.soft(r?.after.status, `${what}: request status unchanged`).toBe(r?.before.status);
  };

  expect.soft(out.fillers?.status, 'filler bulk import answered 200').toBe(200);
  expect.soft(typeof out.bothHeld, 'both slots held').toBe('object');

  // X
  const first = out.x?.firstRun;
  expect.soft(typeof first, 'first retry_failed_imports run finished').toBe('object');
  if (first && typeof first === 'object') {
    expect.soft(first.rows.length, 'first run: one organize row for X').toBe(1);
    expect.soft(first.queued.map((j) => j.state), "first run: X's import waits on audiobook-organize").toEqual(['waiting']);
    expect.soft(first.queued.map((j) => j.id), "first run: X's Bull id is organize-<row id>").toEqual(first.rows.map((r) => organizeBullId(r.id)));
    expect.soft(first.status, 'first run: X stays awaiting_import while it waits').toBe('awaiting_import');
  }
  const second = out.x?.secondRun;
  expect.soft(typeof second, 'second retry_failed_imports run finished').toBe('object');
  if (second && typeof second === 'object') {
    expect.soft(second.skipLine, 'second run logs the already-queued skip for X').toBe(true);
    noChange(second, 'second retry run');
  }
  expect.soft(out.x?.retry?.status, 'Retry answers 409').toBe(409);
  expect.soft((out.x?.retry?.body as { error?: string })?.error, 'Retry error ImportQueued').toBe('ImportQueued');
  noChange(out.x?.retry, 'Retry');

  // Y
  expect.soft(out.y?.queued.map((j) => j.state), "Y's import waits on audiobook-organize").toEqual(['waiting']);
  expect.soft(out.y?.manual?.status, 'manual import answers 409').toBe(409);
  expect.soft((out.y?.manual?.body as { error?: string })?.error, 'manual import refusal text').toBe('An import for this request is already queued or running');
  noChange(out.y?.manual, 'manual import');
  expect.soft(out.y?.bulk?.status, 'bulk import answers 200').toBe(200);
  const yResult = out.y?.bulk?.results.find((r) => r.asin === Y.asin);
  const zResult = out.y?.bulk?.results.find((r) => r.asin === Z.asin);
  expect.soft(yResult, 'bulk import: Y refused').toMatchObject({ success: false, error: 'An import for this book is already queued or running' });
  expect.soft(zResult?.success, 'bulk import: goes on with the other book').toBe(true);
  noChange(out.y?.bulk, 'bulk import', zResult?.requestId);

  // Every queued import finished once
  for (const [asin, id] of Object.entries(allIds)) {
    expect.soft(DELIVERED, `${asin} (${id}) delivered`).toContain(out.drained?.[id]);
    const rows = out.rows?.[asin] || [];
    expect.soft(rows.map((r) => r.status), `${asin}: one import row, completed`).toEqual(['completed']);
    expect.soft(rows.map((r) => r.bullJobId), `${asin}: Bull id organize-<row id>`).toEqual(rows.map((r) => organizeBullId(r.id)));
  }
  expect.soft(Object.keys(allIds).sort(), 'all five requests known').toEqual([...ASINS].sort());
  for (const asin of ASINS) {
    const copies = out.library?.[asin] || [];
    expect.soft(copies.length, `${asin}: one library folder`).toBe(1);
    expect.soft(copies[0]?.m4b?.length, `${asin}: one merged m4b`).toBe(1);
  }

  // Claim guard
  const claim = out.claim;
  expect.soft(typeof claim, 'claim step ran').toBe('object');
  if (claim && typeof claim === 'object') {
    expect.soft(claim.rowStatus, 'the extra import job ends completed').toBe('completed');
    expect.soft(claim.lines.filter((l) => l.startsWith(`Request ${out.x?.requestId} is already imported`)).length, 'one already-imported line').toBe(1);
    expect.soft(claim.shasEqual, 'library unchanged').toBe(true);
    expect.soft(claim.xCopies.length, 'X still one library folder').toBe(1);
  }
});

test.fixme('#629a priority: a user import queued after bulk and retry imports runs before them', async () => {
  // Needs the priority fix: bulk import and retry_failed_imports queue at 9, a user's finished download at 8.
  test.setTimeout(30 * 60_000);
  await withSettings(SETTINGS, async () => {
    const src = `${ROOT}/_src/Long Book`;
    genMp3(src);
    const bulk = [1, 2, 3, 4].map((n) => ({ asin: `B0E2E629P${n}`, title: `E2E Import Priority 629a ${n}` }));
    const folders = bulk.map((b) => `${ROOT}/prio/${b.title} [${b.asin}]`);
    folders.forEach((f) => copyBook(src, f));
    bulk.forEach((b) => seedBook(b.asin, b.title));
    const rmab = await Rmab.loginAdmin();
    const samples: QueueSample[] = [];

    // 1. Two bulk imports fill both slots (held); two more bulk imports wait at priority 9
    holdAllMerges(1_800);
    const res = await rmab.raw('POST', '/api/admin/bulk-import/execute', { imports: bulk.map((b, i) => ({ folderPath: folders[i], asin: b.asin })) });
    const bulkIds: string[] = ((await res.json()).results || []).map((r: { requestId?: string }) => r.requestId).filter(Boolean);
    await sampleUntil(samples, 'false', (s) => s.heldConcat >= 2, { timeoutMs: 5 * 60_000, what: 'two held merges' });

    // 2. A retry_failed_imports import (R, awaiting_import + direct download row) waits at priority 9
    const rBook = seedBook('B0E2E629PR', 'E2E Import Priority 629a R');
    const rId = seededRequest(rBook, 'awaiting_import', 100);
    genMp3(`${ROOT}/prio-r`, SHORT, 951);
    psql(`insert into download_history (id, request_id, indexer_name, torrent_name, selected, download_client, download_status, download_path, completed_at, created_at)
          values (gen_random_uuid(), ${sqlStr(rId)}, 'E2E Direct', 'R', true, 'direct', 'completed', ${sqlStr(`${ROOT}/prio-r`)}, now(), now())`);
    const mark = markJobs();
    await rmab.triggerScheduledJob('retry_failed_imports');
    await retryRunDone(mark);

    // 3. A user's finished download (U, `downloading` 100): its import added as monitor_download adds it, priority 8
    const uBook = seedBook('B0E2E629PU', 'E2E Import Priority 629a U');
    const uId = seededRequest(uBook, 'downloading', 100);
    genMp3(`${ROOT}/prio-u`, SHORT, 961);
    const uPayload = { requestId: uId, audiobookId: uBook, downloadPath: `${ROOT}/prio-u`, cleanupSource: false };
    const uRow = organizeRow(uId, uPayload);
    psql(`update jobs set bull_job_id = ${sqlStr(organizeBullId(uRow))} where id = ${sqlStr(uRow)}`);
    addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...uPayload, jobId: uRow }, { ...APP_JOB_OPTS, priority: 8, jobId: organizeBullId(uRow) });

    const waiting = bullJobs(ORGANIZE_QUEUE, ['waiting']);
    const prio = Object.fromEntries(waiting.map((j) => [String(j.data.requestId), j.priority]));
    for (const id of bulkIds.slice(2)) expect.soft(prio[id], `waiting bulk import ${id} at priority 9`).toBe(9);
    expect.soft(prio[rId], 'retry_failed_imports import at priority 9').toBe(9);
    expect.soft(prio[uId], "the user's import at priority 8").toBe(8);

    // 4. Free one slot: U's import is taken first, the three priority-9 imports still wait
    release(heldPids()[0]);
    const end = Date.now() + 4 * 60_000;
    let uActive = false;
    while (!uActive && Date.now() < end) {
      const s = sampleQueue('false');
      samples.push(s);
      uActive = psql(`select status from jobs where id = ${sqlStr(uRow)}`) !== 'pending';
      if (!uActive) await sleep(1_000);
    }
    const stillWaiting = bullJobs(ORGANIZE_QUEUE, ['waiting']).map((j) => String(j.data.requestId)).sort();
    expect.soft(uActive, "U's import started at the first free slot").toBe(true);
    expect.soft(stillWaiting, 'the priority-9 imports still wait').toEqual([...bulkIds.slice(2), rId].sort());
    expect.soft(Number(psql(`select count(*) from jobs where type = 'organize_files' and status = 'active' and ${newJobsWhere(mark)} and request_id <> ${sqlStr(uId)}`)), 'no priority-9 import started').toBe(0);

    // 5. Drain
    releaseAllHeld();
    const done = await waitDelivered([...bulkIds, rId, uId], 10 * 60_000);
    for (const id of [...bulkIds, rId, uId]) expect.soft(DELIVERED, `${id} delivered`).toContain(done[id]);
    cleanup([...bulk.map((b) => b.asin), 'B0E2E629PR', 'B0E2E629PU']);
  });
});

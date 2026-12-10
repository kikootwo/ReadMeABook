/**
 * Component: E2E regression #629a (one import run per request; import order by priority)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: default (seeded fake ASINs `B0E2E629T1`/`TC`/`E1`, `B0E2E629P1`-`P4`/`PR`/`PU`; no lookup).
 * Exec bridge required. Own stack: run alone or with `--isolate-specs`; it holds merges.
 *
 * 1. Started together: two organize_files jobs for one request (two rows, two `organize-<row id>` Bull
 *    ids, same folder) are added to audiobook-organize in one Promise.all while both slots are free and
 *    every merge is held. No door can queue the second one any more (each refuses while one is queued),
 *    so the spec adds both straight to the queue through the app container's own Bull/Redis. Expect:
 *    Bull took both (processedOn) while the other was still running; exactly one imports; the other ends
 *    `completed` with `Import already running, not started again` and the info line `Import for request
 *    <id> is already running, not starting another`; one `Organizing:`, one library folder + m4b; the
 *    request ends as a control request imported by a single job does; no `request_error` notification.
 * 2. No claim left behind: an import job whose payload names a book id that does not exist fails after
 *    the claim (`Audiobook <id> not found`, not a retryable error), so the processor throws and Bull
 *    retries it (3 attempts, 2 s/4 s backoff). Every attempt runs (`Processing request` x3, the error x3,
 *    no `already running` line), the job ends `failed` in Bull. Then a manual import of the request is
 *    accepted (200) and delivers it.
 * 3. Priority: 4 bulk imports (priority 9; 2 held, 2 waiting), a retry_failed_imports import R (9,
 *    waiting), then a user's finished download U added as monitor_download adds it (priority 8). One held
 *    merge is released: U is taken at the free slot while all three priority-9 imports still wait (read
 *    from Bull); after the drain Bull's processedOn puts U before each of them.
 * Bull state, not the `jobs` row, says whether a job ended. Values first, expect.soft;
 * `629a/import-run-*.json`.
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, writeEvidence, Rmab, stackLogsSync } from '../../lib/harness';
import { heldPids, holdAllMerges, release, releaseAllHeld } from './216-merge-hold';
import { cleanup, eventsSince, markJobs, psql, q, seedBook, sh, sqlStr, withSettings } from './434-helpers';
import type { JobMark } from './242-helpers';
import {
  APP_JOB_OPTS, DELIVERED, ORGANIZE_QUEUE, addBullJob, addBullJobsTogether, bullJobDetails, bullJobs, copyBook, genMp3, libraryCopies,
  organizeBullId, organizeRow, organizeRows, processingRequest, requestStatus, rootFor, sampleQueue, sampleUntil, seededRequest, waitDelivered,
  type BullJobDetail, type QueueSample,
} from './629a-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.describe.configure({ mode: 'default' });

const ROOT = rootFor('run');
const SETTINGS = { chapter_merging_enabled: 'true', metadata_tagging_enabled: 'false', file_rename_enabled: 'false' } as const;
const T = { asin: 'B0E2E629T1', title: 'E2E Import Together 629a T' };
const TC = { asin: 'B0E2E629TC', title: 'E2E Import Single 629a TC' };
const E = { asin: 'B0E2E629E1', title: 'E2E Import Fails 629a E' };
const PRIORITY = [1, 2, 3, 4].map((n) => ({ asin: `B0E2E629P${n}`, title: `E2E Import Priority 629a ${n}` }));
const R = { asin: 'B0E2E629PR', title: 'E2E Import Priority 629a R' };
const U = { asin: 'B0E2E629PU', title: 'E2E Import Priority 629a U' };
const ASINS = [T, TC, E, ...PRIORITY, R, U].map((b) => b.asin);
const SHORT = [30, 31, 32];
const RUNNING_LINE = (id: string) => `Import for request ${id} is already running, not starting another`;
const REFUSED_RESULT = 'Import already running, not started again';
const folderOf = (b: { asin: string; title: string }) => `${ROOT}/short/${b.title} [${b.asin}]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.afterAll(() => {
  try {
    releaseAllHeld();
  } catch {
    /* best effort */
  }
  sh(`rm -rf ${q(ROOT)} /tmp/e2e-ffpids /tmp/e2e-hold-all.sh`);
  cleanup(ASINS);
});

/** Job-event lines after the mark that name the request, plus this container's log lines naming it. */
function linesFor(mark: JobMark, requestId: string) {
  return {
    events: eventsSince(mark).map((e) => `${e.level} ${e.message}`).filter((m) => m.includes(requestId)),
    container: stackLogsSync('rmab').split('\n').filter((l) => l.includes(requestId)),
  };
}
const requestFields = (id: string) =>
  psql(`select json_build_object('status', status, 'progress', progress, 'errorMessage', error_message, 'importAttempts', import_attempts, 'completed', completed_at is not null)::text from requests where id = ${sqlStr(id)}`);
const errorNotifications = (id: string) =>
  Number(psql(`select count(*) from jobs where type = 'send_notification' and request_id = ${sqlStr(id)} and payload->>'event' = 'request_error'`));
/** Two (or more) import rows for one request, each pointing at its own `organize-<row id>`. */
function importRows(requestId: string, payload: Record<string, unknown>, n: number): string[] {
  return Array.from({ length: n }, () => {
    const row = organizeRow(requestId, payload);
    psql(`update jobs set bull_job_id = ${sqlStr(organizeBullId(row))} where id = ${sqlStr(row)}`);
    return row;
  });
}
async function waitBull(ids: string[], done: (d: BullJobDetail[]) => boolean, timeoutMs: number): Promise<BullJobDetail[]> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const d = bullJobDetails(ORGANIZE_QUEUE, ids);
    if (done(d) || Date.now() > end) return d;
    await sleep(1_000);
  }
}
const ended = (d: BullJobDetail) => d.state === 'completed' || d.state === 'failed';

test('#629a two imports of one request started together: one imports, the other is refused', async () => {
  test.setTimeout(15 * 60_000);
  const out: Record<string, unknown> = { image: process.env.E2E_RMAB_IMAGE || '' };
  const samples: QueueSample[] = [];
  let tId = '';
  let bullIds: string[] = [];
  try {
    await withSettings(SETTINGS, async () => {
      genMp3(folderOf(T), SHORT, 1101);
      genMp3(folderOf(TC), SHORT, 1151);
      const tBook = seedBook(T.asin, T.title);
      const cBook = seedBook(TC.asin, TC.title);
      tId = processingRequest(tBook);
      const mark = markJobs();
      const payload = { requestId: tId, audiobookId: tBook, downloadPath: folderOf(T) };
      const rows = importRows(tId, payload, 2);
      holdAllMerges(900);
      bullIds = addBullJobsTogether(ORGANIZE_QUEUE, rows.map((r) => ({ name: 'organize_files', data: { ...payload, jobId: r }, opts: { ...APP_JOB_OPTS, priority: 8, jobId: organizeBullId(r) } })));
      out.added = { requestId: tId, rows, bullIds };
      out.held = await sampleUntil(samples, 'false', (s) => s.heldConcat >= 1, { timeoutMs: 3 * 60_000, what: 'one held merge' }).catch((e) => String(e));
      out.whileHeld = await waitBull(bullIds, (d) => d.some(ended), 60_000);
      out.sampleWhileHeld = sampleQueue('false');
      releaseAllHeld();
      out.drained = await waitDelivered([tId], 5 * 60_000);
      out.bull = await waitBull(bullIds, (d) => d.every(ended), 60_000);
      out.rows = organizeRows(`request_id = ${sqlStr(tId)}`);
      out.lines = linesFor(mark, tId);
      out.library = libraryCopies(T.asin);
      out.request = requestFields(tId);
      out.errorNotifications = errorNotifications(tId);

      // Control: the same kind of request imported by one job
      const cId = processingRequest(cBook);
      const cPayload = { requestId: cId, audiobookId: cBook, downloadPath: folderOf(TC) };
      const [cRow] = importRows(cId, cPayload, 1);
      addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...cPayload, jobId: cRow }, { ...APP_JOB_OPTS, priority: 8, jobId: organizeBullId(cRow) });
      out.controlDrained = await waitDelivered([cId], 5 * 60_000);
      out.control = requestFields(cId);
      out.controlLibrary = libraryCopies(TC.asin);
    });
  } finally {
    try {
      releaseAllHeld();
    } catch {
      /* afterAll tries again */
    }
    writeEvidence('629a/import-run-together.json', { ...out, samples });
  }

  const whileHeld = out.whileHeld as BullJobDetail[];
  const bull = out.bull as BullJobDetail[];
  expect.soft(typeof out.held, 'one merge held').toBe('object');
  const refused = bull.filter((d) => (d.returnvalue as { message?: string } | null)?.message === REFUSED_RESULT);
  const imported = bull.filter((d) => (d.returnvalue as { message?: string } | null)?.message !== REFUSED_RESULT);
  expect.soft(bull.map((d) => d.state), 'both jobs end completed in Bull').toEqual(['completed', 'completed']);
  expect.soft(refused.length, 'exactly one job refused').toBe(1);
  expect.soft(imported.length, 'exactly one job imported').toBe(1);
  expect.soft(whileHeld.filter(ended).map((d) => d.id), 'the refused job ended while the other import was held').toEqual(refused.map((d) => d.id));
  if (refused[0] && imported[0]) {
    expect.soft(refused[0].processedOn, 'the refused job was taken before the import finished').toBeLessThan(imported[0].finishedOn || 0);
    expect.soft(Math.abs((refused[0].processedOn || 0) - (imported[0].processedOn || 0)), 'both taken within 5 s of each other').toBeLessThan(5_000);
  }
  const lines = out.lines as { events: string[]; container: string[] };
  expect.soft(lines.container.filter((l) => l.includes(RUNNING_LINE(tId))).length, 'one already-running line').toBe(1);
  expect.soft(lines.container.filter((l) => l.includes(`Import for request ${tId} is already running from`)).length, 'no folder warning (same folder)').toBe(0);
  expect.soft(stackLogsSync('rmab').split('\n').filter((l) => l.includes(`Organizing: ${T.title} by`)).length, 'one import started').toBe(1);
  expect.soft(lines.container.filter((l) => l.includes(`Request ${tId} completed successfully`)).length, 'one import finished').toBe(1);
  expect.soft(DELIVERED, 'request delivered').toContain((out.drained as Record<string, string>)[tId]);
  const lib = out.library as { m4b: string[] }[];
  expect.soft(lib.length, 'one library folder').toBe(1);
  expect.soft(lib[0]?.m4b.length, 'one m4b').toBe(1);
  expect.soft(out.request, 'request ends as the single-import control').toBe(out.control);
  expect.soft((out.controlLibrary as unknown[]).length, 'control: one library folder').toBe(1);
  expect.soft(out.errorNotifications, 'no request_error notification').toBe(0);
});

test('#629a a failed import retried by Bull leaves no claim behind', async () => {
  test.setTimeout(10 * 60_000);
  const out: Record<string, unknown> = { image: process.env.E2E_RMAB_IMAGE || '' };
  let eId = '';
  await withSettings(SETTINGS, async () => {
    genMp3(folderOf(E), SHORT, 1201);
    const eBook = seedBook(E.asin, E.title);
    eId = processingRequest(eBook);
    const missingBook = '00000000-0000-4000-8000-000000000629';
    const mark = markJobs();
    const payload = { requestId: eId, audiobookId: missingBook, downloadPath: folderOf(E) };
    const [row] = importRows(eId, payload, 1);
    const bullId = organizeBullId(row);
    addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...payload, jobId: row }, { ...APP_JOB_OPTS, priority: 8, jobId: bullId });
    out.added = { requestId: eId, row, bullId, missingBook };
    out.bull = (await waitBull([bullId], (d) => ended(d[0]), 120_000))[0];
    out.statusAfterFailure = requestStatus(eId);
    const failLines = linesFor(mark, eId).container;
    out.failLines = failLines;
    out.counts = {
      processing: failLines.filter((l) => l.includes(`Processing request ${eId}`)).length,
      notFound: stackLogsSync('rmab').split('\n').filter((l) => l.includes(`Error: Audiobook ${missingBook} not found`)).length,
      alreadyRunning: failLines.filter((l) => l.includes(RUNNING_LINE(eId)) || l.includes(`Import for request ${eId} is already running from`)).length,
    };

    // The job has ended: a fresh manual import is accepted and imports
    const rmab = await Rmab.loginAdmin();
    const res = await rmab.raw('POST', '/api/admin/manual-import', { audiobookId: eBook, folderPath: folderOf(E), cleanupSource: false });
    out.manual = { status: res.status, body: await res.json().catch(() => null) };
    out.drained = await waitDelivered([eId], 5 * 60_000);
    out.rows = organizeRows(`request_id = ${sqlStr(eId)}`);
    out.library = libraryCopies(E.asin);
    out.organizing = stackLogsSync('rmab').split('\n').filter((l) => l.includes(`Organizing: ${E.title} by`)).length;
  }).finally(() => writeEvidence('629a/import-run-failure.json', out));

  const bull = out.bull as BullJobDetail;
  expect.soft(bull.state, 'the failing job ends failed in Bull').toBe('failed');
  expect.soft(bull.attemptsMade, 'Bull ran all three attempts').toBe(3);
  expect.soft(bull.failedReason, 'failed for the missing book').toContain('not found');
  const counts = out.counts as Record<string, number>;
  expect.soft(counts.processing, 'every attempt ran the import').toBe(3);
  expect.soft(counts.notFound, 'every attempt failed on the missing book').toBe(3);
  expect.soft(counts.alreadyRunning, 'no attempt refused as already running').toBe(0);
  expect.soft((out.manual as { status: number }).status, 'manual import accepted after the job ended').toBe(200);
  expect.soft(DELIVERED, 'request delivered by the manual import').toContain((out.drained as Record<string, string>)[eId]);
  expect.soft(out.organizing, 'one import started (the manual one)').toBe(1);
  const lib = out.library as { m4b: string[] }[];
  expect.soft(lib.length, 'one library folder').toBe(1);
  expect.soft(lib[0]?.m4b.length, 'one m4b').toBe(1);
});

test('#629a priority: a user import queued after bulk and retry imports is taken before them', async () => {
  test.setTimeout(30 * 60_000);
  const out: Record<string, unknown> = { image: process.env.E2E_RMAB_IMAGE || '' };
  const samples: QueueSample[] = [];
  try {
    await withSettings(SETTINGS, async () => {
      const src = `${ROOT}/_src/Long Book`;
      genMp3(src);
      const folders = PRIORITY.map((b) => `${ROOT}/prio/${b.title} [${b.asin}]`);
      folders.forEach((f) => copyBook(src, f));
      PRIORITY.forEach((b) => seedBook(b.asin, b.title));
      const rmab = await Rmab.loginAdmin();

      // 1. Four bulk imports at priority 9: two fill both slots (held), two wait
      holdAllMerges(1_800);
      const res = await rmab.raw('POST', '/api/admin/bulk-import/execute', { imports: PRIORITY.map((b, i) => ({ folderPath: folders[i], asin: b.asin })) });
      const bulkIds: string[] = ((await res.json()).results || []).map((r: { requestId?: string }) => r.requestId).filter(Boolean);
      out.bulk = { status: res.status, bulkIds };
      out.bothHeld = await sampleUntil(samples, 'false', (s) => s.heldConcat >= 2, { timeoutMs: 5 * 60_000, what: 'two held merges' }).catch((e) => String(e));

      // 2. retry_failed_imports queues R (awaiting_import, direct download row) at priority 9
      const rBook = seedBook(R.asin, R.title);
      const rId = seededRequest(rBook, 'awaiting_import', 100);
      genMp3(folderOf(R), SHORT, 951);
      psql(`insert into download_history (id, request_id, indexer_name, torrent_name, selected, download_client, download_status, download_path, completed_at, created_at)
            values (gen_random_uuid(), ${sqlStr(rId)}, 'E2E Direct', ${sqlStr(R.title)}, true, 'direct', 'completed', ${sqlStr(folderOf(R))}, now(), now())`);
      const mark = markJobs();
      await rmab.triggerScheduledJob('retry_failed_imports');
      for (let i = 0; i < 60 && !eventsSince(mark).some((e) => /^Triggered \d+\/\d+ organize jobs/.test(e.message)); i++) await sleep(2_000);

      // 3. U, a user's finished download (`downloading` 100): its import added as monitor_download adds it, priority 8
      const uBook = seedBook(U.asin, U.title);
      const uId = seededRequest(uBook, 'downloading', 100);
      genMp3(folderOf(U), SHORT, 961);
      const uPayload = { requestId: uId, audiobookId: uBook, downloadPath: folderOf(U) };
      const [uRow] = importRows(uId, uPayload, 1);
      addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...uPayload, jobId: uRow }, { ...APP_JOB_OPTS, priority: 8, jobId: organizeBullId(uRow) });

      const all = bullJobs(ORGANIZE_QUEUE, ['waiting', 'active']).filter((j) => j.name === 'organize_files');
      const waitingBefore = all.filter((j) => j.state === 'waiting');
      out.before = all.map((j) => ({ id: j.id, state: j.state, priority: j.priority, requestId: j.data.requestId }));
      out.ids = { bulkIds, rId, uId, uBull: organizeBullId(uRow) };

      // 4. Free one slot: Bull takes U next, the priority-9 imports still wait
      const firstHeld = heldPids()[0];
      release(firstHeld);
      const end = Date.now() + 5 * 60_000;
      let uState = '';
      while (uState !== 'active' && uState !== 'completed' && Date.now() < end) {
        samples.push(sampleQueue('false'));
        uState = bullJobDetails(ORGANIZE_QUEUE, [organizeBullId(uRow)])[0].state || '';
        if (uState !== 'active') await sleep(1_000);
      }
      const atU = bullJobs(ORGANIZE_QUEUE, ['waiting', 'active']).filter((j) => j.name === 'organize_files');
      out.atUTaken = { uState, jobs: atU.map((j) => ({ id: j.id, state: j.state, priority: j.priority, requestId: j.data.requestId })) };
      out.waitingBeforeIds = waitingBefore.map((j) => j.id);

      // 5. Drain; Bull's processedOn gives the order the jobs were taken
      releaseAllHeld();
      out.drained = await waitDelivered([...bulkIds, rId, uId], 10 * 60_000);
      out.taken = bullJobDetails(ORGANIZE_QUEUE, all.map((j) => j.id))
        .map((d) => ({ ...d, requestId: all.find((j) => j.id === d.id)?.data.requestId }))
        .sort((a, b) => (a.processedOn || 0) - (b.processedOn || 0));
      out.organizingOrder = stackLogsSync('rmab').split('\n').filter((l) => / Organizing: E2E Import Priority 629a /.test(l)).map((l) => l.replace(/^.*Organizing: /, ''));
    });
  } finally {
    try {
      releaseAllHeld();
    } catch {
      /* afterAll tries again */
    }
    writeEvidence('629a/import-run-priority.json', { ...out, samples });
  }

  const ids = out.ids as { bulkIds: string[]; rId: string; uId: string; uBull: string };
  const before = out.before as { id: string; state: string; priority: number; requestId: string }[];
  const waitingBefore = before.filter((j) => j.state === 'waiting');
  expect.soft(typeof out.bothHeld, 'both slots held').toBe('object');
  expect.soft(before.filter((j) => j.state === 'active').length, 'two imports running').toBe(2);
  expect.soft(waitingBefore.map((j) => j.requestId).sort(), 'waiting: two bulk imports, R and U').toEqual([...ids.bulkIds.filter((id) => !before.some((j) => j.state === 'active' && j.requestId === id)), ids.rId, ids.uId].sort());
  for (const j of waitingBefore) expect.soft(j.priority, `waiting ${j.requestId} priority`).toBe(j.requestId === ids.uId ? 8 : 9);
  const atU = out.atUTaken as { uState: string; jobs: { id: string; state: string; requestId: string }[] };
  expect.soft(atU.uState, "U taken at the first free slot").toBe('active');
  expect.soft(atU.jobs.filter((j) => j.state === 'waiting').map((j) => j.requestId).sort(), 'all three priority-9 imports still wait when U is taken')
    .toEqual(waitingBefore.filter((j) => j.requestId !== ids.uId).map((j) => j.requestId).sort());
  const taken = out.taken as (BullJobDetail & { requestId: string })[];
  const uAt = taken.find((d) => d.id === ids.uBull)?.processedOn || Infinity;
  for (const j of waitingBefore.filter((w) => w.requestId !== ids.uId)) {
    expect.soft(uAt, `Bull took U before ${j.requestId}`).toBeLessThan(taken.find((d) => d.id === j.id)?.processedOn || 0);
  }
  for (const id of [...ids.bulkIds, ids.rId, ids.uId]) expect.soft(DELIVERED, `${id} delivered`).toContain((out.drained as Record<string, string>)[id]);
  expect.soft(taken.map((d) => d.state), 'every import completed in Bull').toEqual(taken.map(() => 'completed'));
});

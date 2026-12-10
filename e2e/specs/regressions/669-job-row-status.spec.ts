/**
 * Component: E2E regression #669 (a job that finishes at once ends `completed` in its jobs row)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: default or `--offline-fixtures` (seeded fake ASINs `B0E2E669J1`/`J2`/`R1`: no lookup, no
 * indexer, no download client). Exec bridge required. Best alone (`--specs 669-job-row-status`) or with
 * `--isolate-specs`: Bull keeps only the last 100 completed jobs of `audiobook-jobs`, so a busy
 * neighbour can push this spec's jobs out before they are read (they then read state null).
 *
 * 1. App path: FAST_JOBS admin-owned `awaiting_approval` requests of one seeded book are cancelled all
 *    at once (POST /api/requests/:id/cancel). Each cancel queues one `send_notification`
 *    (`request_cancelled`) through addJob. No notification provider is set up, so the job ends within
 *    milliseconds, often before addJob has written the Bull id to its row: the #669 race (the issue saw
 *    it on this job type). One plain API call per job, nothing slow behind it. Once Bull reports every
 *    job ended, the rows get up to ROW_SETTLE_MS, then each must read `completed` with `completedAt`,
 *    none `pending`/`active`. Without the fix some rows stay `pending`; it depends on timing, so the
 *    Docker stage raises FAST_JOBS if a run without the fix leaves none (keep it under 100, see above).
 * 2. The same race, made certain: the spec replays addJob's order itself (row with a NULL bull_job_id,
 *    the row id as `jobId` in the job data, added through the app container's Bull as the 629a specs
 *    add jobs) and writes the Bull id only after Bull reports the job finished. With the fix the app
 *    finds the row by its own id and it ends `completed`; without it every such row stays `pending`.
 * 3. A retried job: an import job naming a book id that does not exist fails 3 times (2 s / 4 s
 *    backoff), as in 629a-import-run test 2. Its row is sampled while Bull retries: it reads `active` or
 *    `failed` between the first and last attempt, never `completed`, and ends `failed` with `completedAt`
 *    and the error. Its row holds its Bull id before the add, so it passes without the fix too (it
 *    guards the per-job write order, like the unit tests).
 * Forwarded imports keep their own rows: 629a-upgrade-legacy. Values first, expect.soft;
 * `669/job-row-status-{fast,replay,retry}.json`.
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, writeEvidence, Rmab } from '../../lib/harness';
import { AUTHOR, cleanup, psql, seedBook, sqlStr } from './434-helpers';
import {
  APP_JOB_OPTS, MAIN_QUEUE, ORGANIZE_QUEUE, RUN, addBullJob, addBullJobsTogether, bullEnded, bullJobDetails, importRows, jobRows,
  organizeBullId, processingRequest, seededRequests, waitBull, type BullJobDetail, type JobRow,
} from './629a-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.describe.configure({ mode: 'default' });

/** Fast jobs queued through the app at once (at least 20; raise it if a run without the fix leaves no row pending). */
const FAST_JOBS = 24;
/** Fast jobs whose Bull id write the spec holds back (step 2). */
const REPLAY_JOBS = 3;
/** How long a row may take to show what Bull already reports (the app writes it after the event). */
const ROW_SETTLE_MS = 10_000;
const FAST = { asin: 'B0E2E669J1', title: 'E2E Job Row 669 Fast' };
const REPLAY = { asin: 'B0E2E669J2', title: 'E2E Job Row 669 Replay' };
const RETRY = { asin: 'B0E2E669R1', title: 'E2E Job Row 669 Retry' };
const MISSING_BOOK = '00000000-0000-4000-8000-000000000669';
const image = process.env.E2E_RMAB_IMAGE || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.afterAll(() => {
  cleanup([FAST, REPLAY, RETRY].map((b) => b.asin));
});

const countBy = (values: string[]) =>
  values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
/** "3 pending, 1 active of 24" (rows not `completed`), or "none of 24". */
function leftOver(rows: JobRow[]): string {
  const left = countBy(rows.filter((r) => r.status !== 'completed').map((r) => r.status));
  const parts = Object.entries(left).map(([s, n]) => `${n} ${s}`);
  return `${parts.length ? parts.join(', ') : 'none'} of ${rows.length}`;
}
/** Poll `jobRows(where)` every 500 ms until `done` holds or the timeout; the last reading either way. */
async function waitRows(where: string, done: (rows: JobRow[]) => boolean, timeoutMs: number): Promise<JobRow[]> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const rows = jobRows(where);
    if (done(rows) || Date.now() > end) return rows;
    await sleep(500);
  }
}
const allEnded = (rows: JobRow[]) => rows.length > 0 && rows.every((r) => r.status === 'completed' || r.status === 'failed');
const inList = (ids: string[]) => `(${ids.map(sqlStr).join(',')})`;

test('#669 fast jobs queued by the app end completed in their rows', async () => {
  test.setTimeout(5 * 60_000);
  const out: Record<string, unknown> = { image, run: RUN, fastJobs: FAST_JOBS, rowSettleMs: ROW_SETTLE_MS };
  let rows: JobRow[] = [];
  try {
    const book = seedBook(FAST.asin, FAST.title);
    const ids = seededRequests(book, 'awaiting_approval', FAST_JOBS);
    out.requests = ids.length;
    const admin = await Rmab.loginAdmin();
    const answers = await Promise.all(ids.map((id) => admin.raw('POST', `/api/requests/${id}/cancel`).then((r) => String(r.status))));
    out.cancelAnswers = countBy(answers);
    const where = `type = 'send_notification' and request_id in ${inList(ids)}`;
    // addJob writes the Bull id after the add, with the fix or without it: wait until every row has one
    const withIds = await waitRows(where, (r) => r.length >= ids.length && r.every((x) => x.bullJobId), 60_000);
    out.rowsWithBullId = withIds.filter((r) => r.bullJobId).length;
    const bull = await waitBull(MAIN_QUEUE, withIds.map((r) => r.bullJobId).filter(Boolean), (d) => d.every(bullEnded), 60_000);
    out.bull = countBy(bull.map((d) => String(d.state)));
    out.bullRunMs = bull.map((d) => (d.processedOn && d.finishedOn ? d.finishedOn - d.processedOn : null));
    rows = await waitRows(where, allEnded, ROW_SETTLE_MS);
    out.rowStatuses = countBy(rows.map((r) => r.status));
    out.leftOver = leftOver(rows);
    out.rows = rows;
  } finally {
    writeEvidence('669/job-row-status-fast.json', out);
  }

  expect.soft(out.cancelAnswers, 'every cancel answered 200').toEqual({ '200': FAST_JOBS });
  expect.soft(rows.length, 'one send_notification row per cancelled request').toBe(FAST_JOBS);
  expect.soft(out.bull, 'Bull: every notification job completed').toEqual({ completed: FAST_JOBS });
  expect.soft(rows.filter((r) => r.status === 'pending' || r.status === 'active').length, `rows left pending/active: ${leftOver(rows)}`).toBe(0);
  expect.soft(out.rowStatuses, `every row completed; not completed: ${leftOver(rows)}`).toEqual({ completed: FAST_JOBS });
  expect.soft(rows.filter((r) => r.status === 'completed' && !r.completedAt).length, 'completedAt set on every completed row').toBe(0);
});

test('#669 a job that ends before its row holds the Bull id: the row is found by its own id', async () => {
  test.setTimeout(5 * 60_000);
  const out: Record<string, unknown> = { image, run: RUN, replayJobs: REPLAY_JOBS };
  let rows: JobRow[] = [];
  let bullIds: string[] = [];
  try {
    const book = seedBook(REPLAY.asin, REPLAY.title);
    const requestIds = seededRequests(book, 'cancelled', REPLAY_JOBS);
    const payloadFor = (requestId: string) => ({
      event: 'request_cancelled', requestId, title: REPLAY.title, author: AUTHOR, userName: 'e2e-669', timestamp: new Date().toISOString(),
    });
    // addJob's first step: the row, pending, no Bull id yet
    const rowIds = requestIds.map((id) =>
      psql(
        `insert into jobs (id, bull_job_id, request_id, type, status, priority, payload, max_attempts, created_at, updated_at)
         values (gen_random_uuid(), null, ${sqlStr(id)}, 'send_notification', 'pending', 5, ${sqlStr(JSON.stringify(payloadFor(id)))}::jsonb, 3, now(), now()) returning id`
      ).split('\n')[0]
    );
    // Its second step: the Bull job, carrying the row id as `jobId`, with the app's job options
    bullIds = addBullJobsTogether(MAIN_QUEUE, rowIds.map((row, i) => ({
      name: 'send_notification', data: { ...payloadFor(requestIds[i]), jobId: row }, opts: { ...APP_JOB_OPTS, priority: 5 },
    })));
    out.added = rowIds.map((row, i) => ({ row, bullId: bullIds[i] }));
    const bull = await waitBull(MAIN_QUEUE, bullIds, (d) => d.every(bullEnded), 60_000);
    out.bull = countBy(bull.map((d) => String(d.state)));
    const where = `id in ${inList(rowIds)}`;
    out.beforeIdWrite = countBy((await waitRows(where, allEnded, ROW_SETTLE_MS)).map((r) => r.status));
    // Its third step, held back until the job had finished: the Bull id written to the row
    rowIds.forEach((row, i) => psql(`update jobs set bull_job_id = ${sqlStr(bullIds[i])} where id = ${sqlStr(row)}`));
    rows = jobRows(where);
    out.rowStatuses = countBy(rows.map((r) => r.status));
    out.leftOver = leftOver(rows);
    out.rows = rows;
  } finally {
    writeEvidence('669/job-row-status-replay.json', out);
  }

  expect.soft(out.bull, 'Bull: every replayed job completed').toEqual({ completed: REPLAY_JOBS });
  expect.soft(out.beforeIdWrite, `rows completed before the Bull id was written; not completed: ${leftOver(rows)}`).toEqual({ completed: REPLAY_JOBS });
  expect.soft(rows.filter((r) => r.status === 'completed' && r.completedAt).length, 'each row completed with completedAt').toBe(REPLAY_JOBS);
  expect.soft(rows.map((r) => r.bullJobId).sort(), 'each row holds its Bull id').toEqual([...bullIds].sort());
});

interface RetrySample {
  ms: number;
  row: string;
  bullState: string | null;
  attemptsMade: number;
}

test('#669 a retried job reads active or failed while Bull retries and ends failed', async () => {
  test.setTimeout(5 * 60_000);
  const out: Record<string, unknown> = { image, run: RUN };
  const samples: RetrySample[] = [];
  let bull: BullJobDetail | undefined;
  let final: JobRow | undefined;
  try {
    const book = seedBook(RETRY.asin, RETRY.title);
    const requestId = processingRequest(book);
    const payload = { requestId, audiobookId: MISSING_BOOK, downloadPath: `/downloads/e2e-669/${RUN}/missing` };
    const [row] = importRows(requestId, payload, 1);
    const bullId = organizeBullId(row);
    addBullJob(ORGANIZE_QUEUE, 'organize_files', { ...payload, jobId: row }, { ...APP_JOB_OPTS, priority: 8, jobId: bullId });
    out.added = { requestId, row, bullId, missingBook: MISSING_BOOK };
    const t0 = Date.now();
    for (;;) {
      const status = jobRows(`id = ${sqlStr(row)}`)[0]?.status ?? '(no row)';
      bull = bullJobDetails(ORGANIZE_QUEUE, [bullId])[0];
      samples.push({ ms: Date.now() - t0, row: status, bullState: bull.state, attemptsMade: bull.attemptsMade });
      if (bullEnded(bull) || Date.now() - t0 > 120_000) break;
      await sleep(250);
    }
    out.bull = bull;
    final = (await waitRows(`id = ${sqlStr(row)}`, (r) => r[0]?.status === 'failed', ROW_SETTLE_MS))[0];
    out.final = final;
  } finally {
    out.samples = samples;
    writeEvidence('669/job-row-status-retry.json', out);
  }

  // Between the first failed attempt and the end: Bull has made 1 or 2 attempts and the job is not ended
  const retrying = samples.filter((s) => s.attemptsMade >= 1 && s.attemptsMade < 3 && s.bullState !== 'completed' && s.bullState !== 'failed');
  const retryRows = [...new Set(retrying.map((s) => s.row))];
  expect.soft(bull?.state, 'the job ends failed in Bull').toBe('failed');
  expect.soft(bull?.attemptsMade, 'Bull ran all three attempts').toBe(3);
  expect.soft(retrying.length, 'the row was sampled while Bull retried').toBeGreaterThan(0);
  expect.soft(retryRows.filter((s) => s !== 'active' && s !== 'failed'), `while retrying the row read only active or failed (${retryRows.join(', ')})`).toEqual([]);
  expect.soft(samples.filter((s) => s.row === 'completed').length, 'the row never read completed').toBe(0);
  expect.soft(final?.status, 'the row ends failed').toBe('failed');
  expect.soft(final?.completedAt, 'completedAt set').toBeTruthy();
  expect.soft(final?.errorMessage, 'the error is kept').toContain(`Audiobook ${MISSING_BOOK} not found`);
});

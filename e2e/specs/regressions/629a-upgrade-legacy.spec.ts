/**
 * Component: E2E regression #629a across an upgrade (imports left on the old queue are forwarded once)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: `--upgrade-from 1.3.0 --upgrade-specs 629a-upgrade-legacy` (default flags otherwise: seeded
 * fake ASINs, no lookup, no made-up request title). Exec bridge required. run.mjs runs this file on
 * the release image (E2E_PHASE=upgrade-seed), then on the branch image on the same volumes
 * (upgrade-verify). Chapter merging on, tagging and renaming off (the seed sets them; verify puts back
 * values that were there before the seed).
 *   seed (1.3.0): every row the spec needs is written here. L1 a manual import of a generated
 *     ~12.5 min MP3 folder whose merge ffmpeg is held (216-merge-hold.ts), so its organize_files job
 *     is still active on `audiobook-jobs` when run.mjs stops the container. L2 a `processing`
 *     request + a pending organize_files row + its job added to `audiobook-jobs` with
 *     `delay: 3600000` (Bull's own numeric id written back to the row, as addJob does). L3 as L2, but
 *     the row's `bull_job_id` stays NULL (addJob's post-add id write failed).
 *   verify (branch): L2 and L3 promoted (`job.promote()`); L1 comes back by the main queue's stall
 *     check. Each is forwarded exactly once (one `Forwarded legacy organize_files job <old> to
 *     audiobook-organize as organize-<row id>` log line), then delivered with one library folder and
 *     one m4b. Every seeded row ends `completed` holding `organize-<row id>` (L3: the NULL row is
 *     re-pointed, plan change 3 on real Postgres). No organize_files job is left on `audiobook-jobs`.
 *     No requests, audiobooks or download_history rows are added (run.mjs compares the counts; the
 *     spec records its own too). Values are read first, then checked with expect.soft.
 * Fails on main as the branch: no forward line, rows keep numeric ids, L3's row stays `pending`.
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, writeEvidence, Rmab } from '../../lib/harness';
import { heldPid, holdNextMerge } from './216-merge-hold';
import { setConfig } from './library-delete-helpers';
import { psql, seedBook, sqlStr } from './434-helpers';
import {
  DELIVERED, MAIN_QUEUE, ORGANIZE_QUEUE, addBullJob, bullJobs, genMp3, libraryCopies, logLines, organizeBullId, organizeRow, organizeRows,
  processingRequest, promoteJobs, redis, requestStatus, waitDelivered, type BullJobInfo, type LibraryCopy, type OrganizeRow,
} from './629a-helpers';

const phase = process.env.E2E_PHASE ?? '';
const STATE_KEY = 'e2e.629a.legacy';
const DIR = '629a-upgrade-legacy';
const ROOT = '/downloads/e2e-629a/legacy'; // fixed: both phases must name the same folders
const SETTINGS = { chapter_merging_enabled: 'true', metadata_tagging_enabled: 'false', file_rename_enabled: 'false' } as const;
const CASES = {
  l1: { asin: 'B0E2E629L1', title: 'E2E Legacy Import 629a One' },
  l2: { asin: 'B0E2E629L2', title: 'E2E Legacy Import 629a Two' },
  l3: { asin: 'B0E2E629L3', title: 'E2E Legacy Import 629a Three' },
} as const;
type Key = keyof typeof CASES;
const KEYS = Object.keys(CASES) as Key[];
/** The app queue's default job options on 1.3.0 (job-queue.service.ts), so a seeded job is what addJob makes. */
const LEGACY_OPTS = { priority: 8, attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100, removeOnFail: 200 };

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.skip(phase !== 'upgrade-seed' && phase !== 'upgrade-verify', '629a-upgrade-legacy only runs via run.mjs --upgrade-from --upgrade-specs');

interface Seeded {
  audiobookId: string;
  requestId: string;
  rowId: string;
  /** The id of its job on audiobook-jobs (Bull's counter). */
  oldBullId: string;
  folder: string;
}
interface State {
  cases: Record<Key, Seeded>;
  /** Setting values before the seed (null: no row). */
  settings: Record<string, string | null>;
}

const getConfig = (key: string): string | null =>
  psql(`select count(*) from configuration where key = ${sqlStr(key)}`) === '0' ? null : psql(`select value from configuration where key = ${sqlStr(key)}`);
const loadState = (): State => JSON.parse(psql(`select value from configuration where key = ${sqlStr(STATE_KEY)}`));
interface SeedOut {
  phase: string;
  image: string;
  organizeKeysOnRelease?: string;
  l1Import?: { status: number; body: unknown };
  l1HeldPid?: string;
  state?: State;
  rows?: OrganizeRow[];
  statuses?: Record<string, string>;
  mainQueue?: BullJobInfo[];
}
interface CaseOut {
  status: string;
  rows: OrganizeRow[];
  forwardLines: string[];
  forwardFromOld: number;
  stalledLines: number;
  library: LibraryCopy[];
}
interface VerifyOut {
  phase: string;
  image: string;
  state?: State;
  countsBefore?: Record<string, number>;
  countsAfter?: Record<string, number>;
  mainQueueAtStart?: BullJobInfo[];
  mainQueueAtEnd?: BullJobInfo[];
  promoted?: string[];
  delivered?: Record<string, string>;
  forwardLines?: string[];
  perCase?: Record<Key, CaseOut>;
  organizeQueue?: Pick<BullJobInfo, 'id' | 'name' | 'state' | 'priority' | 'attemptsMade'>[];
}

const counts = () => Object.fromEntries(['requests', 'audiobooks', 'download_history'].map((t) => [t, Number(psql(`select count(*) from ${t}`))]));

test('629a upgrade-seed: imports queued on audiobook-jobs by the release (active, delayed, NULL id)', async () => {
  test.skip(phase !== 'upgrade-seed');
  test.setTimeout(15 * 60_000);
  const out: SeedOut = { phase, image: process.env.E2E_RMAB_IMAGE || '' };
  try {
    const settings = Object.fromEntries(Object.keys(SETTINGS).map((k) => [k, getConfig(k)]));
    for (const [k, v] of Object.entries(SETTINGS)) setConfig(k, v);
    out.organizeKeysOnRelease = redis('EXISTS', `bull:${ORGANIZE_QUEUE}:id`, `bull:${ORGANIZE_QUEUE}:wait`, `bull:${ORGANIZE_QUEUE}:active`);
    const rmab = await Rmab.loginAdmin();
    const cases = {} as Record<Key, Seeded>;

    // L1: a real manual import, held in its merge (active at the swap)
    const l1Folder = `${ROOT}/l1/${CASES.l1.title}`;
    genMp3(l1Folder);
    const l1Book = seedBook(CASES.l1.asin, CASES.l1.title);
    holdNextMerge();
    const res = await rmab.raw('POST', '/api/admin/manual-import', { audiobookId: l1Book, folderPath: l1Folder, cleanupSource: false });
    const body = await res.json().catch(() => ({}));
    out.l1Import = { status: res.status, body };
    expect(res.status, 'L1 manual import accepted').toBe(200);
    out.l1HeldPid = await heldPid();
    const l1Row = organizeRows(`request_id = ${sqlStr(body.requestId)}`)[0];
    cases.l1 = { audiobookId: l1Book, requestId: body.requestId, rowId: l1Row?.id ?? '', oldBullId: l1Row?.bullJobId ?? '', folder: l1Folder };

    // L2 and L3: delayed on audiobook-jobs, as a Bull retry backoff leaves them; L3's row has no Bull id
    for (const key of ['l2', 'l3'] as const) {
      const folder = `${ROOT}/${key}/${CASES[key].title}`;
      genMp3(folder, [4, 5, 6], key === 'l2' ? 6292 : 6293); // three tracks: the organizer merges only from 3 files up
      const audiobookId = seedBook(CASES[key].asin, CASES[key].title);
      const requestId = processingRequest(audiobookId);
      const payload = { requestId, audiobookId, downloadPath: folder, cleanupSource: false };
      const rowId = organizeRow(requestId, payload);
      const oldBullId = addBullJob(MAIN_QUEUE, 'organize_files', { ...payload, jobId: rowId }, { ...LEGACY_OPTS, delay: 3_600_000 });
      if (key === 'l2') psql(`update jobs set bull_job_id = ${sqlStr(oldBullId)} where id = ${sqlStr(rowId)}`);
      cases[key] = { audiobookId, requestId, rowId, oldBullId, folder };
    }

    const state: State = { cases, settings };
    setConfig(STATE_KEY, JSON.stringify(state));
    out.state = state;
    out.rows = organizeRows(`id in (${KEYS.map((k) => sqlStr(cases[k].rowId)).join(',')})`);
    out.statuses = Object.fromEntries(KEYS.map((k) => [k, requestStatus(cases[k].requestId)]));
    out.mainQueue = bullJobs(MAIN_QUEUE, ['waiting', 'active', 'delayed']).filter((j) => j.name === 'organize_files');
  } finally {
    writeEvidence(`${DIR}/upgrade-seed.json`, out);
  }

  // The starting point is what the verify phase relies on (hard checks: a bad seed proves nothing)
  const { cases } = out.state as State;
  expect(out.organizeKeysOnRelease, 'the release has no audiobook-organize queue').toBe('0');
  expect(out.statuses, 'all three requests processing').toEqual({ l1: 'processing', l2: 'processing', l3: 'processing' });
  expect(cases.l1.oldBullId, 'L1 row holds a numeric Bull id').toMatch(/^\d+$/);
  const row = (k: Key) => (out.rows || []).find((r) => r.id === cases[k].rowId);
  // 1.3.0 writes the Bull id after the add: a job that turns active first leaves its row `pending`
  // (the add-then-write race); the job's own state below is what shows L1 running
  expect(['active', 'pending'], 'L1 row active, or pending through 1.3.0 add-then-write race').toContain(row('l1')?.status);
  expect(out.l1HeldPid, 'L1 merge held').toBeTruthy();
  expect(row('l2')?.bullJobId, 'L2 row holds its Bull id').toBe(cases.l2.oldBullId);
  expect(row('l3')?.bullJobId, 'L3 row holds no Bull id').toBe('');
  const job = (k: Key) => (out.mainQueue || []).find((j) => j.id === cases[k].oldBullId);
  expect(job('l1')?.state, 'L1 active on audiobook-jobs').toBe('active');
  expect(job('l2')?.state, 'L2 delayed on audiobook-jobs').toBe('delayed');
  expect(job('l3')?.state, 'L3 delayed on audiobook-jobs').toBe('delayed');
});

test('629a upgrade-verify: each legacy import is forwarded once to audiobook-organize and delivered', async () => {
  test.skip(phase !== 'upgrade-verify');
  test.setTimeout(15 * 60_000);
  const out: VerifyOut = { phase, image: process.env.E2E_RMAB_IMAGE || '' };
  let state: State | null = null;
  try {
    state = loadState();
    const { cases } = state;
    out.state = state;
    out.countsBefore = counts();
    out.mainQueueAtStart = bullJobs(MAIN_QUEUE, ['waiting', 'active', 'delayed', 'paused']).filter((j) => j.name === 'organize_files');

    // L2 and L3 come due now (L1 comes back through the main queue's stall check)
    out.promoted = promoteLegacy(cases);
    const requestIds = KEYS.map((k) => cases[k].requestId);
    out.delivered = await waitDelivered(requestIds, 10 * 60_000);
    // The organize queue's completed event writes the row after the request moved on
    await waitRowsFinished(KEYS.map((k) => cases[k].rowId));

    const forwardLines = logLines('Forwarded legacy organize_files job');
    out.forwardLines = forwardLines;
    out.perCase = Object.fromEntries(
      KEYS.map((k) => {
        const c = cases[k];
        const newId = organizeBullId(c.rowId);
        const rows = organizeRows(`request_id = ${sqlStr(c.requestId)}`);
        return [k, {
          status: requestStatus(c.requestId),
          rows,
          forwardLines: forwardLines.filter((l) => l.includes(` as ${newId}`)),
          forwardFromOld: forwardLines.filter((l) => l.includes(`job ${c.oldBullId} to ${ORGANIZE_QUEUE} as ${newId}`)).length,
          stalledLines: logLines(`Job ${c.oldBullId} stalled`).length,
          library: libraryCopies(CASES[k].asin),
        }];
      })
    ) as Record<Key, CaseOut>;
    out.mainQueueAtEnd = bullJobs(MAIN_QUEUE, ['waiting', 'active', 'delayed', 'paused']).filter((j) => j.name === 'organize_files');
    out.organizeQueue = bullJobs(ORGANIZE_QUEUE).map((j) => ({ id: j.id, name: j.name, state: j.state, priority: j.priority, attemptsMade: j.attemptsMade }));
    out.countsAfter = counts();
  } finally {
    if (state) for (const [k, v] of Object.entries(state.settings)) if (v !== null) setConfig(k, v); // no delete: verify must not shrink a table
    writeEvidence(`${DIR}/upgrade-verify.json`, out);
  }

  // The try block threw (and the test failed) unless both were read
  const cases = state!.cases;
  const perCase = out.perCase!;
  expect.soft(out.promoted, 'L2 and L3 promoted on audiobook-jobs').toEqual([cases.l2.oldBullId, cases.l3.oldBullId]);
  for (const k of KEYS) {
    const c = cases[k];
    const r = perCase[k];
    expect.soft(DELIVERED, `${k}: delivered`).toContain(r.status);
    expect.soft(r.rows.map((x) => x.id), `${k}: still one import row (the seeded one)`).toEqual([c.rowId]);
    expect.soft(r.rows[0]?.status, `${k}: its row ends completed`).toBe('completed');
    expect.soft(r.rows[0]?.bullJobId, `${k}: its row holds organize-<row id>`).toBe(organizeBullId(c.rowId));
    expect.soft(r.forwardLines.length, `${k}: forwarded exactly once`).toBe(1);
    expect.soft(r.forwardFromOld, `${k}: the forward line names its old id ${c.oldBullId}`).toBe(1);
    expect.soft(r.library.length, `${k}: one library folder`).toBe(1);
    expect.soft(r.library[0]?.m4b?.length, `${k}: one merged m4b`).toBe(1);
  }
  expect.soft(perCase.l1.stalledLines, 'L1 came back through the stall check').toBeGreaterThanOrEqual(1);
  expect.soft(out.mainQueueAtEnd, 'no organize_files job left on audiobook-jobs').toEqual([]);
  for (const k of KEYS) {
    const job = (out.organizeQueue || []).find((j) => j.id === organizeBullId(cases[k].rowId));
    expect.soft(job?.state, `${k}: completed on audiobook-organize`).toBe('completed');
  }
  expect.soft(out.countsAfter, 'verify added no requests, audiobooks or download_history rows').toEqual(out.countsBefore);
});

/** Promote L2 and L3 (delayed an hour by the seed) on audiobook-jobs; the ids promoted, [] on error. */
function promoteLegacy(cases: Record<Key, Seeded>): string[] {
  try {
    return promoteJobs(MAIN_QUEUE, [cases.l2.oldBullId, cases.l3.oldBullId]);
  } catch {
    return [];
  }
}

/** Wait (up to 60 s) until the rows leave pending/active/stuck; no throw (the checks report it). */
async function waitRowsFinished(rowIds: string[]) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const open = psql(`select count(*) from jobs where id in (${rowIds.map(sqlStr).join(',')}) and status not in ('completed', 'failed', 'cancelled')`);
    if (open === '0') return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

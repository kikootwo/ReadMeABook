/**
 * Component: E2E regression #629a (a container stop during imports on audiobook-organize ends cleanly)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Flags: `--stop-specs 629a-stop --stop-cycles 1 --stop-time 10` (default flags otherwise: the four
 * books are seeded fake ASINs `B0E2E629S1`-`S4`, no lookup, no made-up request title; not
 * combinable with --upgrade-from). Exec bridge required. Judged on an image built through the
 * harness. Merging on, tagging and renaming off. State in configuration `e2e.629a.stop`.
 *   stop-0  four generated ~12.5 min MP3 books bulk-imported in one execute with every merge held
 *           (216-merge-hold.ts holdAllMerges): 2 running (held) and 2 waiting on audiobook-organize.
 *           The holds are not released: the harness stops the container with both imports running.
 *   stop-1  stop/stop-1 reading (E2E_STOP_RESULTS): the app's own part (SIGTERM kill event → `[App]
 *           node exited`) ≤ 6 s with jobs running, the whole container exits inside the stop time
 *           with exit 0 (no SIGKILL: no 137, no wrapper watchdog), both running imports named in a
 *           `organize_files … left for retry on next start` line and counted in `[Shutdown] Done …`
 *           (a scheduled job of another type that is running at the stop is left for retry too, and
 *           is not counted against the imports), healthy again. After the start, sampled every 1 s
 *           until all four are
 *           delivered: never more than 2 imports at once (LLEN :active, running concat ffmpegs, active
 *           rows); the two cut imports rerun once (one `Job organize-<row> stalled` line each), the two
 *           waiting ones never stalled; every request delivered with one `completed successfully`
 *           line, one import row `completed` holding `organize-<row id>`, one library folder with one
 *           m4b; nothing left open on audiobook-organize.
 * A reading spoiled by a Docker VM clock step (e2e/lib/stop-clock.mjs) is never asserted and the stop
 * is repeated with the same load: stop-0 leaves the harness a repeat hook (holdMergesOnRepeat) that it
 * runs right after that restart, so every merge is held again before the cut imports rerun, however
 * slow the host; phase stop-0-rearm-<a> then waits for 2 held, 2 waiting. stop-1 asserts the repeated
 * stop like a first one. A job cut twice reaches the stall limit and its request is reset to
 * awaiting_import; it is queued again with retry_failed_imports, and stop-1 checks delivery and single
 * import only (the per-job stall counts are recorded, not asserted).
 * Values are read first and checked with expect.soft (`629a-stop/<phase>.json`).
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, stackLogsSync, writeEvidence, Rmab } from '../../lib/harness';
import { heldPids, holdAllMerges, holdMergesOnRepeat, stopHoldingMerges } from './216-merge-hold';
import { setConfig } from './library-delete-helpers';
import { psql, seedBook, sqlStr } from './434-helpers';
import {
  DELIVERED, ORGANIZE_CAP, copyBook, genMp3, importLineCounts, libraryCopies, logLines, openOrganizeJobs, organizeBullId, organizeRows,
  requestStatus, rootFor, sampleQueue, type LibraryCopy, type OrganizeRow, type QueueSample,
} from './629a-helpers';

const phase = process.env.E2E_PHASE ?? '';
/** stop-0-rearm-<a>: the harness discarded stop 1's reading (VM clock step) and sets it up again */
const rearm = Number(process.env.E2E_STOP_REARM || 0);
const STATE_KEY = 'e2e.629a.stop';
const DIR = '629a-stop';
const SETTINGS = { chapter_merging_enabled: 'true', metadata_tagging_enabled: 'false', file_rename_enabled: 'false' } as const;
const BOOKS = [1, 2, 3, 4].map((n) => ({ asin: `B0E2E629S${n}`, title: `E2E Stop Import 629a ${n}` }));
const APP_LIMIT_SECONDS = 6;

type Stop = {
  cycle: number; stopIndex?: number; attempt?: number; valid?: boolean; invalidReasons?: string[]; repeatHook?: string;
  stopTime: number; appStopSeconds: number | null; containerStopSeconds: number | null;
  pgCheckpointSeconds: number | null; killToDieSeconds: number | null; stopSeconds: number;
  exitCode: number | null; health: string[]; healthySeconds: number | null;
};
const allStops: Stop[] = JSON.parse(process.env.E2E_STOP_RESULTS || '[]');
const discarded = allStops.filter((s) => s.cycle === 1 && s.valid === false);
const reading = allStops.find((s) => s.cycle === 1 && s.valid !== false) ?? null;

interface State {
  requestIds: string[];
  /** Book title of each request (bulk results carry the ASIN). */
  titles: Record<string, string>;
  /** Requests whose import was running when a stop landed (every try), and the ones waiting at the first stop. */
  cut: string[];
  waiting: string[];
}

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.skip(!/^stop-\d(-rearm-\d)?$/.test(phase), '629a-stop only runs via run.mjs --stop-specs');

const BANNER = 'ReadMeABook Unified Container Starting';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const loadState = (): State => JSON.parse(psql(`select value from configuration where key = ${sqlStr(STATE_KEY)}`));
const saveState = (s: State) => setConfig(STATE_KEY, JSON.stringify(s));
const whereIn = (ids: string[]) => `request_id in (${ids.map(sqlStr).join(',') || "''"})`;
/** Requests whose import row reads `active` (the ones a stop now would cut). */
const runningRequests = (ids: string[]) => organizeRows(`${whereIn(ids)} and status = 'active'`).map((r) => r.requestId);

/**
 * Requests reset to awaiting_import (a job cut twice reached the stall limit) are queued again by
 * retry_failed_imports, once per request; returns the ids queued this call.
 */
async function requeueReset(rmab: Rmab, ids: string[], done: Set<string>): Promise<string[]> {
  const reset = ids.filter((id) => !done.has(id) && requestStatus(id) === 'awaiting_import');
  if (reset.length === 0) return [];
  reset.forEach((id) => done.add(id));
  await rmab.triggerScheduledJob('retry_failed_imports');
  return reset;
}

/** Hold every merge and wait until two imports are held: 2 running, the rest waiting (reset ones queued again). */
async function holdTwo(rmab: Rmab, samples: QueueSample[], ids: string[], requeued: Set<string>): Promise<QueueSample> {
  holdAllMerges(1_800);
  const end = Date.now() + 5 * 60_000;
  for (;;) {
    const s = sampleQueue(whereIn(ids));
    samples.push(s);
    if (s.heldConcat >= ORGANIZE_CAP && s.activeRows === ORGANIZE_CAP) return s;
    if (Date.now() > end) throw new Error(`two imports never held; last sample ${JSON.stringify(s)}`);
    await requeueReset(rmab, ids, requeued);
    await sleep(1_000);
  }
}

test('#629a stop with imports running and waiting', async () => {
  test.setTimeout(30 * 60_000);
  const rmab = await Rmab.loginAdmin();
  const out: Record<string, unknown> = { phase, image: process.env.E2E_RMAB_IMAGE || '' };
  const save = () => writeEvidence(`${DIR}/${phase}.json`, out);
  const samples: QueueSample[] = [];

  if (rearm) {
    const state = loadState();
    try {
      out.discarded = discarded;
      // The harness ran stop-0's repeat hook right after the restart: the cut imports' reruns are held
      out.repeatHook = discarded.at(-1)?.repeatHook ?? null;
      // A request cut twice is reset to awaiting_import: holdTwo queues it again
      const requeued = new Set<string>();
      out.held = await holdTwo(rmab, samples, state.requestIds, requeued).catch((e: Error) => e.message);
      out.requeued = [...requeued];
      out.running = runningRequests(state.requestIds);
      saveState({ ...state, cut: [...new Set([...state.cut, ...(out.running as string[])])] });
      out.heldPids = heldPids();
      out.samples = samples;
    } finally {
      stopHoldingMerges(); // held merges stay stopped for the repeated stop
      save();
    }
    expect.soft(out.repeatHook, 'merges held again by the repeat hook right after the restart').toBe('ran');
    expect(typeof out.held, 'stop 1 rearmed: two imports held').toBe('object');
    return;
  }

  if (phase === 'stop-0') {
    try {
      for (const [k, v] of Object.entries(SETTINGS)) setConfig(k, v);
      const root = rootFor('stop');
      const src = `${root}/_src/Long Book`;
      genMp3(src);
      const folders = BOOKS.map((b) => `${root}/bulk/${b.title} [${b.asin}]`);
      folders.forEach((f) => copyBook(src, f));
      BOOKS.forEach((b) => seedBook(b.asin, b.title));
      holdAllMerges(1_800);
      holdMergesOnRepeat(1_800); // a discarded stop is repeated with both imports held again
      const res = await rmab.raw('POST', '/api/admin/bulk-import/execute', { imports: BOOKS.map((b, i) => ({ folderPath: folders[i], asin: b.asin })) });
      const body = await res.json().catch(() => ({}));
      const results: { asin: string; success: boolean; requestId?: string; error?: string }[] = body.results || [];
      out.execute = { status: res.status, results };
      const ok = results.filter((r) => r.success && r.requestId);
      const requestIds = ok.map((r) => r.requestId as string);
      const titles = Object.fromEntries(ok.map((r) => [r.requestId as string, BOOKS.find((b) => b.asin === r.asin)?.title ?? '']));
      out.held = await holdTwo(rmab, samples, requestIds, new Set()).catch((e: Error) => e.message);
      await sleep(3_000);
      out.atStop = sampleQueue(whereIn(requestIds));
      const running = runningRequests(requestIds);
      const state: State = { requestIds, titles, cut: running, waiting: requestIds.filter((id) => !running.includes(id)) };
      saveState(state);
      out.state = state;
      out.heldPids = heldPids();
      out.samples = samples;
    } finally {
      stopHoldingMerges(); // the held merges stay stopped: the harness stops the container next
      save();
    }
    const atStop = out.atStop as QueueSample;
    const state = out.state as State;
    expect(state.requestIds.length, 'four imports queued').toBe(4);
    expect([atStop.heldConcat, atStop.active, atStop.waiting, atStop.activeRows], '2 running (held), 2 waiting').toEqual([2, 2, 2, 2]);
    expect(state.cut.length, 'two imports running at the stop').toBe(2);
    return;
  }

  // stop-1
  const state = loadState();
  const ids = state.requestIds;
  const requeued = new Set<string>();
  try {
    const logs = stackLogsSync('rmab');
    const seg = logs.split(BANNER);
    // The segment that ends with this stop's lines (its container start is reading.stopIndex)
    const at = reading?.stopIndex ?? discarded.at(-1)?.stopIndex ?? 1;
    const stopSeg = seg[at] ?? '';
    const from = Math.max(0, stopSeg.lastIndexOf('[App] Stop requested'));
    const tail = stopSeg.slice(from);
    out.stop = {
      reading, discarded,
      done: tail.split('\n').filter((l) => l.includes('[Shutdown] Done in')).map((l) => l.trim().slice(0, 300)),
      leftForRetry: tail.split('left for retry on next start').length - 1,
      // The imports alone: a scheduled job of another type can be running at the stop as well
      importsLeftForRetry: tail.split(/\r?\n/)
        .filter((l) => / organize_files \(request [0-9a-f-]{36}\) still running; left for retry on next start/.test(l)).length,
      watchdog: tail.includes('[App] node did not stop within'),
      status137: tail.includes('node exited (status 137)'),
    };
    save();

    // After the start: every import runs to the end, never more than two at once
    const delivered = new Set<string>();
    const end = Date.now() + 20 * 60_000;
    while (Date.now() < end) {
      samples.push(sampleQueue(whereIn(ids)));
      for (const id of ids) if (DELIVERED.includes(requestStatus(id))) delivered.add(id);
      // Cut twice (a repeated stop): the stall limit reset it; queue it again
      await requeueReset(rmab, ids, requeued);
      if (delivered.size === ids.length) break;
      await sleep(1_000);
    }
    await sleep(5_000); // the completed events reach the rows
    const all = stackLogsSync('rmab');
    out.requeued = [...requeued];
    out.statuses = Object.fromEntries(ids.map((id) => [id, requestStatus(id)]));
    out.max = {
      active: Math.max(...samples.map((s) => s.active)),
      runningConcat: Math.max(...samples.map((s) => s.runningConcat + s.heldConcat)),
      activeRows: Math.max(...samples.map((s) => s.activeRows)),
    };
    out.rows = Object.fromEntries(ids.map((id) => [id, organizeRows(`request_id = ${sqlStr(id)}`)]));
    out.stalled = Object.fromEntries(ids.map((id) => [id, (out.rows as Record<string, OrganizeRow[]>)[id].map((r) => logLines(`Job ${organizeBullId(r.id)} stalled`).length)]));
    out.lines = Object.fromEntries(ids.map((id) => [id, importLineCounts(all, id, state.titles[id] ?? '')]));
    out.library = Object.fromEntries(BOOKS.map((b) => [b.asin, libraryCopies(b.asin)]));
    out.openJobs = openOrganizeJobs();
    out.samples = samples;
  } finally {
    save();
  }

  // The stop reading: never asserted when spoiled by a clock step
  const stop = out.stop as { done: string[]; leftForRetry: number; importsLeftForRetry: number; watchdog: boolean; status137: boolean };
  if (!reading) {
    expect.soft(discarded.length, `stop 1: no valid reading in ${discarded.length} tries (Docker VM clock step)`).toBe(0);
  } else {
    const s = (v: number | null) => (v === null ? 'unread' : `${v} s`);
    console.log(`[629a-stop] app ${s(reading.appStopSeconds)}, container ${s(reading.containerStopSeconds)}, kill → die ${s(reading.killToDieSeconds)}, `
      + `docker CLI ${reading.stopSeconds} s, exit ${reading.exitCode}`);
    expect.soft(reading.appStopSeconds ?? 99, "app's own stop (kill → node exited), imports running").toBeLessThanOrEqual(APP_LIMIT_SECONDS);
    expect.soft(reading.containerStopSeconds ?? 99, "container exited inside the stop time, before Docker's kill").toBeLessThan(reading.stopTime);
    expect.soft(reading.exitCode, "exit 0, not 137 from Docker's SIGKILL").toBe(0);
    expect.soft(reading.health.at(-1), 'healthy again after start').toBe('healthy');
    expect.soft(stop.watchdog, 'node stopped on its own (no wrapper watchdog)').toBe(false);
    expect.soft(stop.status137, 'node not SIGKILLed').toBe(false);
    const counted = /\(finished \d+, left (\d+) for retry\)/.exec(stop.done.at(-1) ?? '');
    expect.soft(stop.importsLeftForRetry, 'both running imports left for retry').toBe(2);
    expect.soft(Number(counted?.[1] ?? -1), "the shutdown's own count matches its per-job lines").toBe(stop.leftForRetry);
  }

  const max = out.max as { active: number; runningConcat: number; activeRows: number };
  const rows = out.rows as Record<string, OrganizeRow[]>;
  const lines = out.lines as Record<string, { started: number; completed: number }>;
  const lib = out.library as Record<string, LibraryCopy[]>;
  expect.soft(Object.values(out.statuses as object).every((s) => DELIVERED.includes(s)), 'all four delivered').toBe(true);
  expect.soft(max.active, 'never more than two on bull:audiobook-organize:active').toBeLessThanOrEqual(ORGANIZE_CAP);
  expect.soft(max.runningConcat, 'never more than two merges at once').toBeLessThanOrEqual(ORGANIZE_CAP);
  expect.soft(max.activeRows, 'never more than two import rows active').toBeLessThanOrEqual(ORGANIZE_CAP);
  expect.soft(samples.length, 'sampled after the start').toBeGreaterThan(0);
  for (const id of ids) {
    expect.soft(lines[id].completed, `${id}: imported once`).toBe(1);
    const done = rows[id].filter((r) => r.status === 'completed');
    expect.soft(done.length, `${id}: one completed import row`).toBe(1);
    expect.soft(done[0]?.bullJobId, `${id}: holds organize-<row id>`).toBe(organizeBullId(done[0]?.id ?? ''));
  }
  if (discarded.length === 0) {
    const stalled = out.stalled as Record<string, number[]>;
    for (const id of state.cut) expect.soft(stalled[id], `${id}: cut, rerun once`).toEqual([1]);
    for (const id of state.waiting) expect.soft(stalled[id], `${id}: waiting, never stalled`).toEqual([0]);
    for (const id of ids) expect.soft(rows[id].length, `${id}: one import row`).toBe(1);
  }
  for (const b of BOOKS) {
    expect.soft(lib[b.asin].length, `${b.asin}: one library folder`).toBe(1);
    expect.soft(lib[b.asin][0]?.m4b.length, `${b.asin}: one m4b`).toBe(1);
  }
  expect.soft(out.openJobs, 'nothing left open on audiobook-organize').toEqual([]);
});

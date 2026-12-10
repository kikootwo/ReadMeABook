/**
 * Component: E2E regression #540 (the app stops cleanly when the container stops)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Run with `--offline-fixtures --overrides abs-fake-metadata` next to the stop flags below; judged
 * on an image built through the harness (`--worktree`) only.
 * run.mjs --stop-specs 540-stop --stop-cycles 4 --stop-time 10 runs the phases below; between two
 * phases the harness runs a timed `docker stop --time 10` on this run's rmab container and starts it
 * again (stop/stop-<n>.json). Times start at Docker's kill event for SIGTERM (daemon clock). The app's
 * own part (to `[App] node exited`) has limits: 2 s idle, 6 s with a job running. Every stop's whole
 * container (to its exit) must end inside the stop time with exit 0. PostgreSQL's shutdown checkpoint,
 * which a busy disk stretches by seconds, and the docker CLI's wall time are logged only. A merge is held
 * busy by SIGSTOPping its ffmpeg (generated audio, short fixtures), so a job is reliably running when
 * the stop lands.
 *   stop-0  merging on, tagging off, waits for an idle app               → stop 1 (E1: idle)
 *   stop-1  E1 log order; martian merge held                             → stop 2 (E2: job running)
 *   stop-2  E2 log lines, rerun → downloaded, temp leftovers; artemis merge held, node SIGKILLed
 *           (crash: no ffmpeg left, app restarted), rerun held again     → stop 3 (second cut)
 *   stop-3  E4: the request cut twice is reset and imported by retry_failed_imports; E3: phm merge
 *           held, released together with a SIGTERM sent straight to app-start.sh (app restart with
 *           the database up, not supervisorctl); passes whether the import ends inside the drain
 *           or is left for retry and rerun once, as long as it ends in one import; then node is
 *           frozen (SIGSTOP)                                             → stop 4 (E5: node frozen)
 *   stop-4  E5: the wrapper SIGKILLs node at 6 s by wall clock; the container exits before Docker's
 *           kill, PostgreSQL shuts down cleanly, no recovery on the next start
 * A stop reading spoiled by a Docker VM clock step (e2e/lib/stop-clock.mjs) is never asserted: the harness
 * runs phase stop-<k-1>-rearm-<a> (set stop k up again) and repeats the stop, at most 3 times. Stop 1's
 * rearm waits for an idle app like stop-0 (540-helpers.ts waitForIdleApp), and stop 1 checks its shutdown
 * summary (`finished 0, left 0 for retry`).
 * Values are read first and checked with expect.soft, so a run on main records every difference.
 * Exec bridge required.
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, Rmab, stackLogsSync, writeEvidence, type Book } from '../../lib/harness';
import { psql, setConfig, sh, sqlStr } from './library-delete-helpers';
import { IDLE_LIMIT_MS, idleWaitProblem, pids, poll, segments, sleep, waitForIdleApp } from './540-helpers';

const phase = process.env.E2E_PHASE ?? '';
/** stop-<k-1>-rearm-<a>: the harness discarded stop k's reading (VM clock step) and sets stop k up again */
const rearm = Number(process.env.E2E_STOP_REARM || 0);
/**
 * From the SIGTERM kill event (daemon clock): appStopSeconds to `[App] node exited`, containerStopSeconds to
 * the exit, both asserted; pgCheckpointSeconds, killToDieSeconds, stopSeconds (CLI): logged only. A reading
 * with `valid: false` held a VM clock step (stop-clock.mjs) and is never asserted; `stopIndex` is its place
 * among all stops (= its log segment).
 */
type Stop = {
  cycle: number; stopIndex?: number; attempt?: number; valid?: boolean; invalidReasons?: string[];
  stopTime: number; appStopSeconds: number | null; containerStopSeconds: number | null;
  pgCheckpointSeconds: number | null; killToDieSeconds: number | null; stopSeconds: number;
  exitCode: number | null; health: string[]; healthySeconds: number | null;
};
const allStops: Stop[] = JSON.parse(process.env.E2E_STOP_RESULTS || '[]');
const stops = allStops.filter((s) => s.valid !== false);
/** Stop k was repeated after a discarded reading (its scenario was set up again by a rearm phase) */
const retried = (k: number) => allStops.some((s) => s.cycle === k && s.valid === false);

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.skip(!/^stop-\d(-rearm-\d)?$/.test(phase), '540-stop only runs via run.mjs --stop-specs');
test.setTimeout(15 * 60_000);

const count = (text: string, needle: string) => text.split(needle).length - 1;
const lines = (text: string, re: RegExp) => text.split('\n').filter((l) => re.test(l)).map((l) => l.trim().slice(0, 300));

/** What stop k left in the logs, and what the following start reported. */
function stopReport(k: number) {
  const timing = stops.find((s) => s.cycle === k) ?? null;
  const discarded = allStops.filter((s) => s.cycle === k && s.valid === false);
  const seg = segments();
  // No valid reading: the lines are the last try's (evidence only, never asserted)
  const at = timing?.stopIndex ?? discarded.at(-1)?.stopIndex ?? k;
  const stop = seg[at] ?? '';
  const next = seg[at + 1] ?? '';
  // PostgreSQL also stops at container start (entrypoint init) and a crash restarts node: look after the last stop request
  const from = Math.max(0, stop.lastIndexOf('[App] Stop requested'));
  const atAfter = (needle: string) => stop.indexOf(needle, from);
  const tail = stop.slice(from);
  return {
    timing,
    discarded,
    shutdown: lines(stop, /\[Shutdown\]|\[App\] (Stop requested|node did not stop|node exited|Ending leftover)/),
    // The shutdown's own summary for this stop, and the jobs it ran into (left for retry, or finished in the drain)
    summary: lines(tail, /\[Shutdown\] Done in/)[0] ?? '',
    jobsAtStop: lines(tail, /\[Shutdown\] Job .* still running|\[JobQueue\] Job \S+ completed/),
    order: {
      sigterm: atAfter('[Shutdown] SIGTERM received'), done: atAfter('[Shutdown] Done in'), nodeExited: atAfter('[App] node exited'),
      watchdog: atAfter('[App] node did not stop within'),
      pgFastShutdown: atAfter('received fast shutdown request'), pgDown: atAfter('database system is shut down'),
    },
    terminatingConnections: count(stop, 'terminating connection due to administrator command'),
    recoveryNextStart: count(next, 'database system was not properly shut down') + count(next, 'automatic recovery in progress'),
  };
}

const status = (id: string) => psql(`select status from requests where id = ${sqlStr(id)}`);
const organizeJobs = (id: string) =>
  psql(`select bull_job_id || ':' || status from jobs where request_id = ${sqlStr(id)} and type = 'organize_files' order by created_at`).split('\n').filter(Boolean);
const NODE = 'next-server';
const healthy = () => poll(() => sh('curl -sf --max-time 2 http://localhost:3030/api/health >/dev/null && echo ok || true').trim() === 'ok', 120_000);

/** Hold the next merge's ffmpeg (SIGSTOP) once it starts; its PID lands in /tmp/e2e-ffpid. */
function holdNextMerge() {
  const skip = pids('ffmpeg').join(' ');
  sh(`rm -f /tmp/e2e-ffpid
cat > /tmp/e2e-hold.sh <<'EOS'
#!/bin/bash
skip=" $1 "
for _ in $(seq 1 15000); do
  for d in /proc/[0-9]*; do
    read -r c < "$d/comm" 2>/dev/null || continue
    [ "$c" = ffmpeg ] || continue
    p="\${d#/proc/}"
    case "$skip" in *" $p "*) continue ;; esac
    case "$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null)" in *concat*) kill -STOP "$p" && echo "$p" > /tmp/e2e-ffpid && exit 0 ;; esac
  done
  sleep 0.02
done
EOS
setsid bash /tmp/e2e-hold.sh '${skip}' >/dev/null 2>&1 </dev/null &`);
}
const heldPid = () => poll(() => sh('cat /tmp/e2e-ffpid 2>/dev/null || true').trim(), 240_000, 1000);

/**
 * Rearm after a discarded stop: hold the next merge of a request whose job that stop cut. Cut once, Bull
 * reruns it (held here); cut twice, the request is reset to awaiting_import and retry_failed_imports
 * queues a new job (held here). `reset` says whether the reset was seen.
 */
async function holdRerun(rmab: Rmab, id: string) {
  holdNextMerge();
  let reset = false;
  const pid = await poll(async () => {
    const held = sh('cat /tmp/e2e-ffpid 2>/dev/null || true').trim();
    if (held) return held;
    if (!reset && status(id) === 'awaiting_import') {
      reset = true;
      await rmab.triggerScheduledJob('retry_failed_imports');
    }
    return null;
  }, 240_000, 1000);
  return { pid, reset };
}

const requestByAsin = (asin: string) =>
  psql(`select r.id from requests r join audiobooks a on a.id = r.audiobook_id where a.audible_asin = ${sqlStr(asin)} and r.deleted_at is null`);
const MARTIAN = 'B082BHJMFF';
const ARTEMIS = 'B072R1CY4P';

async function requestHeld(rmab: Rmab, scenario: string, key: 'martian' | 'artemis' | 'phm') {
  await fakeArr.scenario(scenario);
  const book: Book = (await fakeArr.books())[key];
  holdNextMerge();
  const id = (await rmab.requestBook(book)).request.id;
  const pid = await heldPid();
  return { id, pid };
}

test('#540 stop phases', async () => {
  const rmab = await Rmab.loginAdmin();
  const out: Record<string, unknown> = { phase };
  const save = () => writeEvidence(`540/${phase}.json`, out); // after each step, so a failure keeps what was read

  if (rearm) {
    // Stop <rearm> again with the same scenario: idle (1: once the restart's overdue jobs are done), a job held
    // (2: martian, 3: artemis), node frozen (4)
    out.rearm = { stop: rearm, discarded: allStops.filter((s) => s.cycle === rearm && s.valid === false) };
    if (rearm === 1) {
      // The restart queues the jobs its scheduler pass finds overdue: idle means after they are done
      const wait = await waitForIdleApp();
      out.rearm = { ...(out.rearm as object), idleWait: wait };
      save();
      expect(wait.idle, `stop 1 rearmed: app idle within ${IDLE_LIMIT_MS / 1000} s of the restart (${idleWaitProblem(wait)})`).toBe(true);
    }
    if (rearm === 2 || rearm === 3) {
      const id = requestByAsin(rearm === 2 ? MARTIAN : ARTEMIS);
      const held = await holdRerun(rmab, id);
      out.rearm = { ...(out.rearm as object), id, ...held, status: status(id), jobs: organizeJobs(id) };
      save();
      // E4 (the request cut twice is reset) is seen here when stop 3's first reading was discarded
      if (rearm === 3 && phase.endsWith('-rearm-2')) expect.soft(held.reset, 'request cut twice is reset').toBe(true);
      expect(held.pid, `stop ${rearm} rearmed: merge held`).toBeTruthy();
    }
    if (rearm === 4) {
      const frozen = pids(NODE);
      sh(`for p in ${frozen.join(' ')}; do kill -STOP "$p"; done`);
      out.rearm = { ...(out.rearm as object), node: frozen };
      save();
      expect(frozen.length, 'node found to freeze').toBeGreaterThan(0);
    }
    save();
    return;
  }

  if (phase === 'stop-0') {
    setConfig('chapter_merging_enabled', 'true');
    setConfig('metadata_tagging_enabled', 'false');
    // The first start's scheduler pass runs its overdue jobs too: stop 1 is idle only once they are done
    const wait = await waitForIdleApp();
    out.idleWait = wait;
    out.idle = { ffmpeg: pids('ffmpeg').length, activeJobs: psql(`select count(*) from jobs where status = 'active'`) };
    save();
    expect(wait.idle, `stop 1: app idle within ${IDLE_LIMIT_MS / 1000} s of the start (${idleWaitProblem(wait)})`).toBe(true);
  }

  if (phase === 'stop-1') {
    out.e1 = stopReport(1);
    save();
    const held = await requestHeld(rmab, 'stop-merge-martian', 'martian');
    out.martian = { ...held, status: status(held.id), jobs: organizeJobs(held.id) };
    expect(held.pid, 'martian merge held').toBeTruthy();
  }

  if (phase === 'stop-2') {
    out.e2 = stopReport(2);
    save();
    const martian = requestByAsin(MARTIAN);
    // A repeated stop 2 can cut the job twice (reset to awaiting_import): its import is then retried
    let retriedImport = false;
    const done = await poll(async () => {
      const now = status(martian);
      if (retried(2) && !retriedImport && now === 'awaiting_import') {
        retriedImport = true;
        await rmab.triggerScheduledJob('retry_failed_imports');
      }
      return ['downloaded', 'available'].includes(now) ? now : null;
    }, 240_000);
    out.e2Recovery = {
      status: status(martian), done, jobs: organizeJobs(martian),
      stalledLog: count(stackLogsSync('rmab'), 'stalled'),
      tmp: sh('ls -la /tmp/readmeabook 2>&1 || true'),
      tmpTagCopies: sh("find /downloads -name '*.tmp' 2>/dev/null | head -20; true"),
      partials: sh("find /media -name '.rmab-partial-*' 2>/dev/null | head; true"),
      library: sh("find /media/audiobooks -type f 2>/dev/null | sort | head -40; true"),
    };

    save();

    // Crash: node SIGKILLed during a held merge
    const held = await requestHeld(rmab, 'asin-merge', 'artemis');
    const nodeBefore = pids(NODE);
    sh(`for p in ${nodeBefore.join(' ')}; do kill -KILL "$p"; done`);
    // Second cut: the rerun starts within seconds of the restart, so hold it now
    holdNextMerge();
    const restarted = await poll(() => {
      const now = pids(NODE);
      return now.length > 0 && now.every((p) => !nodeBefore.includes(p)) ? now : null;
    }, 60_000, 1000);
    const ffmpegAfterCrash = pids('ffmpeg').filter((p) => p === held.pid); // the held rerun is a new PID
    out.crash = {
      ...held, nodeBefore, nodeAfter: restarted, ffmpegAfterCrash, healthy: await healthy(),
      wrapperLines: lines(stackLogsSync('rmab'), /\[App\] (node exited|ERROR|Ending leftover)/).slice(-4),
    };
    save();
    // The harness then stops the container while the rerun is held
    const rerun = await heldPid();
    out.crash = { ...(out.crash as object), rerunHeld: rerun, jobs: organizeJobs(held.id) };
    expect.soft(ffmpegAfterCrash, 'no ffmpeg left after the crash').toEqual([]);
    expect(rerun, 'artemis rerun held for the second cut').toBeTruthy();
  }

  if (phase === 'stop-3') {
    out.e2b = stopReport(3);
    save();
    const artemis = requestByAsin(ARTEMIS);
    const reset = await poll(() => (status(artemis) !== 'processing' ? status(artemis) : null), 150_000);
    const resetMessage = psql(`select coalesce(error_message, '') from requests where id = ${sqlStr(artemis)}`);
    if (reset === 'awaiting_import') await rmab.triggerScheduledJob('retry_failed_imports');
    const imported = await poll(() => (['downloaded', 'available'].includes(status(artemis)) ? status(artemis) : null), 180_000);
    out.e4 = { statusAfterSecondCut: reset ?? 'processing (unchanged after 150 s)', resetMessage, imported, final: status(artemis), jobs: organizeJobs(artemis) };
    save();
    // Stop 3 repeated: the reset after the second cut was checked in phase stop-2-rearm-2, and the job the
    // repeat cut is a new one (Bull reruns it, or resets it if cut twice)
    if (!retried(3)) expect.soft(reset, 'request cut twice is reset').toBe('awaiting_import');
    expect.soft(imported, 'retried import completes').toBeTruthy();

    // E3: app restart with PostgreSQL and Redis still up. SIGTERM goes straight to app-start.sh (what
    // supervisord sends it), not through supervisorctl; supervisord's autorestart starts it again.
    // The held merge is released at the same moment. Whether the import ends inside the 3.5 s drain
    // depends on the host, so both outcomes pass if they end consistently in one import.
    const held = await requestHeld(rmab, 'asin-merge-tagged', 'phm');
    const nodeBefore = pids(NODE);
    const wrapper = pids('app-start.sh');
    out.e3 = { ...held, wrapper };
    save();
    if (held.pid) sh(`kill -CONT ${held.pid}; kill -TERM ${wrapper.join(' ')}`);
    const restarted = await poll(() => {
      const now = pids(NODE);
      return now.length > 0 && now.every((p) => !nodeBefore.includes(p)) ? now : null;
    }, 60_000, 1000);
    await healthy();
    const logs = stackLogsSync('rmab');
    const done = lines(logs, /\[Shutdown\] Done in/).at(-1) ?? '';
    const finishedInWindow = /finished 1, left 0 for retry/.test(done);
    const leftForRetry = /finished 0, left 1 for retry/.test(done);
    const statusRightAfter = status(held.id);
    await sleep(75_000); // a job left active reruns through the stall check by now
    const final = await poll(() => (['downloaded', 'available'].includes(status(held.id)) ? status(held.id) : null), 180_000);
    const jobs = organizeJobs(held.id);
    const stalled = jobs.map((j) => count(stackLogsSync('rmab'), `Job ${j.split(':')[0]} stalled`));
    out.e3 = {
      ...held, wrapper, restarted, outcome: finishedInWindow ? 'finished in the drain' : leftForRetry ? 'left for retry' : 'neither',
      statusRightAfter, final: final ?? status(held.id), jobs, stalled,
      shutdown: lines(logs, /\[Shutdown\] (SIGTERM|Done|Job )|\[App\] node exited/).slice(-5),
    };
    expect.soft(restarted, 'app started again').toBeTruthy();
    expect.soft(done, 'stop reports the job finished or left for retry').toMatch(/finished 1, left 0 for retry|finished 0, left 1 for retry/);
    expect.soft(final, 'request imported').toMatch(/^(downloaded|available)$/);
    expect.soft(jobs.map((j) => j.split(':')[1]), 'one jobs row, completed').toEqual(['completed']);
    if (finishedInWindow) {
      expect.soft(statusRightAfter, 'imported before node exited').toMatch(/^(downloaded|available)$/);
      expect.soft(stalled, 'not rerun after the restart').toEqual([0]);
    } else {
      expect.soft(stalled, 'rerun once after the restart').toEqual([1]);
    }

    // E5: node frozen (SIGSTOP), so it cannot run its shutdown; the harness then stops the container
    const frozen = pids(NODE);
    sh(`for p in ${frozen.join(' ')}; do kill -STOP "$p"; done`);
    out.e5Frozen = { node: frozen, state: frozen.map((p) => sh(`cut -d' ' -f3 /proc/${p}/stat 2>/dev/null || true`).trim()) };
    expect(frozen.length, 'node found to freeze').toBeGreaterThan(0);
  }

  if (phase === 'stop-4') {
    out.e5 = stopReport(4);
  }

  save();

  // Checks on values already written. Every stop: the whole container exits on its own inside the stop
  // time, exit 0. Stops 1-3: the app's own part (SIGTERM → node exited) within its limit. A missing
  // reading is 99 and fails. PostgreSQL's checkpoint and the CLI time are notes.
  const e = (out.e1 ?? out.e2 ?? out.e2b) as ReturnType<typeof stopReport> | undefined;
  const f = out.e5 as ReturnType<typeof stopReport> | undefined;
  const timing = (e ?? f)?.timing;
  if (timing) {
    const s = (v: number | null) => (v === null ? 'unread' : `${v} s`);
    const note = `app ${s(timing.appStopSeconds)} (kill → node exited), container ${s(timing.containerStopSeconds)} (kill → exit), `
      + `PostgreSQL checkpoint ${s(timing.pgCheckpointSeconds)}, kill → die ${s(timing.killToDieSeconds)}, docker CLI ${timing.stopSeconds} s, exit ${timing.exitCode}`;
    test.info().annotations.push({ type: `stop ${timing.cycle} seconds`, description: note });
    console.log(`[540-stop] stop ${timing.cycle}: ${note}`);
  }
  // No valid reading after the last try: the phase fails on the clock message alone; nothing read from that
  // stop (timings, log segment) is asserted
  const noValid = (r: ReturnType<typeof stopReport> | undefined) => !!r && !r.timing && r.discarded.length > 0;
  for (const r of [e, f]) {
    if (!r) continue;
    for (const d of r.discarded) {
      console.log(`[540-stop] stop ${d.cycle} try ${d.attempt} discarded: ${(d.invalidReasons ?? []).join('; ')}`);
    }
    if (noValid(r)) {
      expect.soft(r.discarded.length, `stop ${r.discarded[0].cycle}: no valid reading in ${r.discarded.length} tries, the Docker VM clock `
        + `stepped inside every stop window (${r.discarded.at(-1)?.invalidReasons?.join('; ')})`).toBe(0);
      continue;
    }
    expect.soft(r.timing?.containerStopSeconds ?? 99, "container exited inside the stop time, before Docker's kill (kill → exit)")
      .toBeLessThan(r.timing?.stopTime ?? 10);
    expect.soft(r.timing?.exitCode, "exit 0, not 137 from Docker's SIGKILL").toBe(0);
    expect.soft(r.timing?.health.at(-1), 'healthy again after start').toBe('healthy');
    expect.soft(r.order.pgDown, 'PostgreSQL shut down cleanly').toBeGreaterThan(r.order.pgFastShutdown);
    expect.soft(r.recoveryNextStart, 'no crash recovery on the next start').toBe(0);
  }
  if (e && !noValid(e)) {
    const appLimit = phase === 'stop-1' ? 2 : 6;
    expect.soft(e.timing?.appStopSeconds ?? 99, `app's own stop seconds (kill → node exited), ${phase === 'stop-1' ? 'idle' : 'job running'}`)
      .toBeLessThanOrEqual(appLimit);
    expect.soft(e.order.sigterm, '[Shutdown] SIGTERM received').toBeGreaterThanOrEqual(0);
    expect.soft(e.order.done, 'Done after SIGTERM').toBeGreaterThan(e.order.sigterm);
    expect.soft(e.order.nodeExited, 'wrapper waited for node').toBeGreaterThan(e.order.done);
    expect.soft(e.order.pgFastShutdown, 'PostgreSQL stopped after node').toBeGreaterThan(e.order.nodeExited);
    expect.soft(e.terminatingConnections, 'no sessions left for PostgreSQL to end').toBe(0);
    if (phase !== 'stop-1') expect.soft(e.shutdown.join('\n'), 'job left for retry').toContain('left for retry on next start');
    // The idle stop really was idle: its own summary names no job, so a busy one fails on the job, not on the time
    if (phase === 'stop-1') {
      expect.soft(e.summary, `idle stop: no job running at the stop (${e.jobsAtStop.join('; ') || 'no job named'})`)
        .toMatch(/finished 0, left 0 for retry/);
    }
  }
  if (f && !noValid(f)) {
    // Frozen node: the wrapper's wall-clock watchdog ends it (its 6 s is the app's part here, logged), so
    // PostgreSQL and Redis still stop cleanly; container, exit code and recovery are checked above
    expect.soft(f.order.sigterm, 'frozen node ran no shutdown').toBe(-1);
    expect.soft(f.order.watchdog, 'wrapper SIGKILLed node by wall clock').toBeGreaterThanOrEqual(0);
    expect.soft(f.order.nodeExited, 'node exited after the watchdog').toBeGreaterThan(f.order.watchdog);
    expect.soft(f.shutdown.join('\n'), 'node status 137').toContain('node exited (status 137)');
    expect.soft(f.order.pgFastShutdown, 'PostgreSQL stopped after node').toBeGreaterThan(f.order.nodeExited);
  }
});

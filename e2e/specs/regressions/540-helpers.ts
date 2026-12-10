/**
 * Component: E2E regression #540 helpers (polling, log segments, PIDs, waiting for an idle app)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * waitForIdleApp: at each start the scheduler's start-up pass queues the jobs it finds overdue
 * (Library Scan, Audible Data Refresh on the first restart after setup). An idle stop measured while
 * one of them runs is not idle, so stop 1 waits for them first, the first time and when repeated.
 */

import { stackLogsSync } from '../../lib/harness';
import { psql, sh } from './library-delete-helpers';

export const BANNER = 'ReadMeABook Unified Container Starting';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until fn returns a value, or null at the timeout (main never gets there for some checks). */
export async function poll<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number, intervalMs = 2000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch { /* retry */ }
    if (Date.now() > end) return null;
    await sleep(intervalMs);
  }
}

/** rmab logs split at each container start: segment k ends with stop k's lines. */
export const segments = () => stackLogsSync('rmab').split(BANNER);

/** PIDs whose comm starts with `comm` (node shows as "next-server (v…", truncated to 15 chars) */
export const pids = (comm: string) =>
  sh(`for d in /proc/[0-9]*; do c=$(cat "$d/comm" 2>/dev/null) || continue; case "$c" in "${comm}"*) echo "\${d#/proc/}" ;; esac; done; true`).split(/\s+/).filter(Boolean);

/**
 * Every Bull queue the app can have: `audiobook-jobs`, and `audiobook-organize` for imports once they get a
 * queue of their own. A queue that does not exist has no keys and reads as empty, so naming both is right
 * before and after that split.
 */
const QUEUES = ['audiobook-jobs', 'audiobook-organize'];
const REDIS_DOWN = 'redis-unreachable';

/**
 * Jobs Bull holds as running or due to run on the app's queues, as `<queue> <list> <id> <name>`: the `active`
 * and `wait` lists, and `delayed` jobs other than the cron repeats (`repeat:…`). Bull is asked, not the jobs
 * table: a fast job's row can lag (#669). null when Redis does not answer PING: a failed `redis-cli` inside
 * `$(…)` prints no line, which would read as idle.
 */
export function bullJobs(): string[] | null {
  const out = sh(`redis-cli PING 2>/dev/null | grep -qx PONG || { echo ${REDIS_DOWN}; exit 0; }
for q in ${QUEUES.join(' ')}; do k="bull:$q"
for l in active wait; do for id in $(redis-cli LRANGE "$k:$l" 0 -1); do echo "$q $l $id $(redis-cli HGET "$k:$id" name)"; done; done
for id in $(redis-cli ZRANGE "$k:delayed" 0 -1); do case "$id" in repeat:*) ;; *) echo "$q delayed $id $(redis-cli HGET "$k:$id" name)" ;; esac; done
done; true`).split('\n').map((l) => l.trim()).filter(Boolean);
  return out.includes(REDIS_DOWN) ? null : out;
}

/** The newest app start has finished the scheduler's start-up pass (overdue jobs are queued before this line). */
export function schedulerStarted(): boolean {
  const seg = segments().at(-1) ?? '';
  const init = seg.lastIndexOf('[Scheduler] Initializing scheduler service');
  return init >= 0 && seg.indexOf('[Scheduler] Scheduler service started', init) > init;
}

/** `bull` null: Redis did not answer, which counts as busy */
type Busy = { bull: string[] | null; ffmpeg: string[]; activeRows: string[] };
const busyNow = (): Busy => ({
  bull: bullJobs(),
  ffmpeg: pids('ffmpeg'),
  // Evidence only: a row can stay `active` after Bull is done with its job (and lag behind it)
  activeRows: psql(`select coalesce(bull_job_id, '-') || ' ' || type from jobs where status = 'active' order by created_at`).split('\n').filter(Boolean),
});
const isBusy = (b: Busy) => b.bull === null || b.bull.length > 0 || b.ffmpeg.length > 0;
export const describeBusy = (b: Busy | null) =>
  !b ? 'nothing read' : [
    ...(b.bull === null ? ['Redis did not answer PING (Bull unread)'] : b.bull.map((j) => `Bull ${j}`)),
    ...b.ffmpeg.map((p) => `ffmpeg pid ${p}`),
  ].join('; ') || 'nothing';

/**
 * Limit for the wait; it assumes `--offline-fixtures`, which the spec requires. The longest start-up job is
 * audible_refresh: a 15-30 s batch cooldown between its popular and new-releases fetches
 * (audible-refresh.processor.ts). Under `--offline-fixtures` each Audible fetch is answered 403 at once, and
 * a 403 is not retried (audible.service.ts fetchWithRetry retries a timeout or network error, 429 and 5xx,
 * up to 12 times with backoff), so the refresh takes about its cooldown. The e2e admin has no category
 * sections, so no category cooldowns follow. About 30 s, with room for a loaded host.
 */
export const IDLE_LIMIT_MS = 120_000;
/** No job in Bull and no ffmpeg for this long counts as idle (a finished job can queue a follow-up). */
export const IDLE_HOLD_MS = 5_000;

/**
 * Wait until the newest start's scheduler pass is over and then no job runs or is due (Bull, Redis
 * answering) and no ffmpeg runs, for IDLE_HOLD_MS in a row. `idle: false` at IDLE_LIMIT_MS; `lastBusy` is
 * what was still running.
 */
export async function waitForIdleApp() {
  const t0 = Date.now();
  let started = false;
  let atStart: Busy | null = null;
  let lastBusy: Busy | null = null;
  let quietSince: number | null = null;
  let polls = 0;
  for (;;) {
    started ||= schedulerStarted();
    const now = busyNow();
    polls++;
    atStart ??= now;
    const quiet = started && !isBusy(now);
    if (quiet) quietSince ??= Date.now();
    else {
      quietSince = null;
      if (isBusy(now)) lastBusy = now;
    }
    const waitedMs = Date.now() - t0;
    if (quietSince !== null && Date.now() - quietSince >= IDLE_HOLD_MS) {
      return { idle: true, waitedMs, polls, schedulerStarted: started, atStart, lastBusy, end: now };
    }
    if (waitedMs > IDLE_LIMIT_MS) {
      return { idle: false, waitedMs, polls, schedulerStarted: started, atStart, lastBusy: quiet ? lastBusy : now, end: now };
    }
    await sleep(1000);
  }
}

/** What kept a wait from ending idle, for the phase's failure message */
export const idleWaitProblem = (w: Awaited<ReturnType<typeof waitForIdleApp>>) =>
  w.schedulerStarted ? `still running: ${describeBusy(w.lastBusy)}` : 'the scheduler start-up pass never ended ([Scheduler] Scheduler service started)';

/**
 * Component: E2E regression #540 helpers (polling, log segments, PIDs, waiting for an idle app)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * waitForIdleApp: after a restart the scheduler's start-up pass queues the jobs it finds overdue
 * (Library Scan, Audible Data Refresh on the first restart after setup). An idle stop measured while
 * one of them runs is not idle, so the repeated idle stop waits for them first.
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

const QUEUE = 'bull:audiobook-jobs';

/**
 * Jobs Bull holds as running or due to run on the app's queue, as `<list> <id> <name>`: the `active` and
 * `wait` lists, and `delayed` jobs other than the repeatable ones (`repeat:…`, the cron schedule), i.e.
 * retries waiting out their backoff. Bull is asked, not the jobs table: a fast job's row can lag (#669).
 */
export function bullJobs(): string[] {
  return sh(`for l in active wait; do for id in $(redis-cli LRANGE ${QUEUE}:$l 0 -1); do echo "$l $id $(redis-cli HGET ${QUEUE}:$id name)"; done; done
for id in $(redis-cli ZRANGE ${QUEUE}:delayed 0 -1); do case "$id" in repeat:*) ;; *) echo "delayed $id $(redis-cli HGET ${QUEUE}:$id name)" ;; esac; done; true`)
    .split('\n').map((l) => l.trim()).filter(Boolean);
}

/** The newest app start has finished the scheduler's start-up pass (overdue jobs are queued before this line). */
export function schedulerStarted(): boolean {
  const seg = segments().at(-1) ?? '';
  const init = seg.lastIndexOf('[Scheduler] Initializing scheduler service');
  return init >= 0 && seg.indexOf('[Scheduler] Scheduler service started', init) > init;
}

type Busy = { bull: string[]; ffmpeg: string[]; activeRows: string[] };
const busyNow = (): Busy => ({
  bull: bullJobs(),
  ffmpeg: pids('ffmpeg'),
  // Evidence only: a row can stay `active` after Bull is done with its job (and lag behind it)
  activeRows: psql(`select coalesce(bull_job_id, '-') || ' ' || type from jobs where status = 'active' order by created_at`).split('\n').filter(Boolean),
});
export const describeBusy = (b: Busy | null) =>
  !b ? 'nothing read' : [...b.bull.map((j) => `Bull ${j}`), ...b.ffmpeg.map((p) => `ffmpeg pid ${p}`)].join('; ') || 'nothing';

/**
 * Limit for the wait. The longest start-up job is audible_refresh: a 15-30 s batch cooldown between its
 * popular and new-releases fetches (audible-refresh.processor.ts), each fetch failing at once offline or
 * ending at the HTML client's 15 s timeout (audible.service.ts); the e2e admin has no category sections,
 * so no category cooldowns follow. At most 30 + 2 × 15 = 60 s, doubled for a loaded host.
 */
export const IDLE_LIMIT_MS = 120_000;
/** No job in Bull and no ffmpeg for this long counts as idle (a finished job can queue a follow-up). */
export const IDLE_HOLD_MS = 5_000;

/**
 * Wait until the newest start's scheduler pass is over and then no job runs or is due (Bull) and no ffmpeg
 * runs, for IDLE_HOLD_MS in a row. `idle: false` at IDLE_LIMIT_MS; `lastBusy` is what was still running.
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
    const quiet = started && now.bull.length === 0 && now.ffmpeg.length === 0;
    if (quiet) quietSince ??= Date.now();
    else {
      quietSince = null;
      if (now.bull.length || now.ffmpeg.length) lastBusy = now;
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

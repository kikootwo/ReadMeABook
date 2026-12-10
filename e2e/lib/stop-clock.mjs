/**
 * Component: E2E stop flow, clock-step guard (a stop reading spoiled by a VM clock step is discarded and repeated)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Docker Desktop's VM wall clock can step (seen: +2.7 to +3.3 s about every 30 s; once -8.1 s then +10.8 s
 * within 300 ms). Every daemon-timed reading (kill/die events, log timestamps, supervisord's stopwaitsecs)
 * runs on that clock; `docker stop`'s duration is timed on the host's monotonic clock. A step inside a stop
 * window stretches the daemon-timed readings and lets supervisord kill node early, so such a reading says
 * nothing about the app. Two signals, either one marks a reading invalid:
 *  - gap: kill → die (VM clock) longer than the docker CLI wall time (host clock) that wraps it. Without a
 *    step it is always shorter: a busy daemon delays the die, and the CLI waits for the die.
 *  - probe: the VM wall clock (Date.now() in the fake-arr container, which stays up) read just before and
 *    just after the stop, against the host's monotonic clock over the same span.
 */

import { run } from './docker.mjs';

/**
 * Gap threshold, from the 2026-12-09 release-check runs (kill → die minus CLI seconds):
 *   spoiled: +2.47, +2.124, +1.974 (run 1 stops 1, 2, 4; stops 2 and 4 failed their limits)
 *   clean:   -0.662 (run 1 stop 3), -0.333, -0.656, -0.133, -0.81 (run 2)
 * A step is at least 2.7 s, so a spoiled gap lands far above 0; 0.05 s allows for the CLI time's rounding
 * to 0.01 s and the event's own few ms.
 */
export const GAP_LIMIT_SECONDS = 0.05;
/**
 * Probe thresholds, skew = VM elapsed - host elapsed. Between steps the drifting VM clock runs 9-10 % slow
 * (59.06 s in 65.57 s; +2.7 s caught up every 30 s), so a clean window reads about -0.1 s per second of
 * window, plus the jitter of two `docker exec`s (each read is the midpoint of an exec, at most
 * PROBE_EXEC_LIMIT_SECONDS long, else the probe is unread). A +2.7 s step over a 15 s window still reads
 * above +1.0; a backward step (-8 s) reads far below the slow drift's floor.
 */
export const SKEW_FORWARD_SECONDS = 1.0;
export const SKEW_BACKWARD_BASE_SECONDS = 1.0;
export const SKEW_BACKWARD_RATE = 0.15;
export const PROBE_EXEC_LIMIT_SECONDS = 0.5;
/** Extra stops per cycle after an invalid reading */
export const MAX_RETRIES = 3;
/** Test switch: <cycles, e.g. 2,4> marks those cycles' first reading invalid (self-check of the retry path) */
export const FORCE_ENV = 'RMAB_E2E_STOP_FORCE_INVALID';
export const FORCED_NOTE = `test switch ${FORCE_ENV} was set: not a release reading`;

const round3 = (v) => Math.round(v * 1000) / 1000;

/**
 * One stop reading → { valid, reasons }. `stopSeconds` is host-timed, `killToDieSeconds` VM-timed;
 * `clock` is a probe result ({ skewSeconds, hostSeconds }) or null. A signal that is unread gives no
 * evidence either way; with neither read the reading counts as valid (a null limit reading still fails
 * in the spec).
 */
export function classifyStop({ stopSeconds, killToDieSeconds, clock = null }) {
  const reasons = [];
  if (Number.isFinite(stopSeconds) && Number.isFinite(killToDieSeconds) && killToDieSeconds - stopSeconds > GAP_LIMIT_SECONDS) {
    reasons.push(`kill → die ${killToDieSeconds} s (VM clock) > docker CLI ${stopSeconds} s (host clock)`);
  }
  if (clock && Number.isFinite(clock.skewSeconds) && Number.isFinite(clock.hostSeconds)) {
    const floor = -(SKEW_BACKWARD_BASE_SECONDS + SKEW_BACKWARD_RATE * clock.hostSeconds);
    if (clock.skewSeconds > SKEW_FORWARD_SECONDS) {
      reasons.push(`VM clock ran ${clock.skewSeconds} s ahead of the host's over the ${clock.hostSeconds} s stop window (forward step)`);
    } else if (clock.skewSeconds < floor) {
      reasons.push(`VM clock ran ${-clock.skewSeconds} s behind the host's over the ${clock.hostSeconds} s stop window (backward step)`);
    }
  }
  return { valid: reasons.length === 0, reasons };
}

/**
 * Two probe reads ({ vmMs, hostNs: BigInt midpoint, execSeconds }) → { skewSeconds, hostSeconds }, or null
 * when either is unread or its exec ran too long to place in time.
 */
export function clockSkew(before, after) {
  const ok = (p) => p && Number.isFinite(p.vmMs) && typeof p.hostNs === 'bigint' && p.execSeconds <= PROBE_EXEC_LIMIT_SECONDS;
  if (!ok(before) || !ok(after)) return null;
  const hostSeconds = Number(after.hostNs - before.hostNs) / 1e9;
  return { skewSeconds: round3((after.vmMs - before.vmMs) / 1000 - hostSeconds), hostSeconds: round3(hostSeconds) };
}

/** This run's fake-arr container (compose project + service), or null. */
export function fakeArrContainer(project) {
  const ids = run('docker', [
    'ps', '-q', '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.service=fake-arr',
  ], { capture: true, allowFail: true, quiet: true }).split(/\s+/).filter(Boolean);
  return ids.length === 1 ? ids[0] : null;
}

/** The VM wall clock read in a running container, placed at the host-monotonic midpoint of the exec. */
export function probeClock(id) {
  if (!id) return null;
  const t0 = process.hrtime.bigint();
  const out = run('docker', ['exec', id, 'node', '-e', 'process.stdout.write(String(Date.now()))'],
    { capture: true, allowFail: true, quiet: true, timeoutMs: 15_000 });
  const t1 = process.hrtime.bigint();
  const vmMs = /^\d{13}$/.test(String(out).trim()) ? Number(String(out).trim()) : NaN;
  return { vmMs, hostNs: (t0 + t1) / 2n, execSeconds: round3(Number(t1 - t0) / 1e9) };
}

/**
 * One cycle's stop with retries. `stopOnce()` → reading (stopAndStart's result, container started again
 * and healthy); `rearm(try)` → Promise<status> runs the spec part that sets the stop's scenario up again;
 * `record(reading)` keeps each reading. An invalid reading is recorded (valid: false, with its reasons and
 * both timings), logged in one line and repeated, at most MAX_RETRIES times; a valid reading ends the cycle
 * whatever its values (a failing valid reading fails in the spec, never retried). `forceInvalid` (the test
 * switch) marks the first try invalid. An invalid reading's `discardedBy` is 'clock step' when the clock
 * signals said so (the switch may also be set), else 'test switch'. Returns { reading, tries, rearmStatus }.
 * `stopOnce(repeats)` gets `repeats(raw)` → true when this try's reading (stopSeconds, killToDieSeconds,
 * clock: all read before the container starts again) will be discarded AND another try follows; the
 * stop flow uses it to run the spec's repeat hook right after that start, before the rearm phase.
 */
export async function stopWithRetries({ cycle, stopOnce, rearm, record, log = console.log, forceInvalid = false }) {
  let rearmStatus = 0;
  let reading = null;
  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    if (attempt > 1) rearmStatus = Math.max(rearmStatus, await rearm(attempt));
    const forced = forceInvalid && attempt === 1;
    const repeats = (r) => attempt <= MAX_RETRIES && (forced || !classifyStop(r).valid);
    const raw = await stopOnce(repeats);
    const { reasons } = classifyStop(raw);
    const clockStep = reasons.length > 0;
    const invalidReasons = forced ? [...reasons, `forced invalid (${FORCE_ENV})`] : reasons;
    reading = { ...raw, attempt, valid: !clockStep && !forced, invalidReasons };
    if (!reading.valid) reading.discardedBy = clockStep ? 'clock step' : 'test switch';
    record(reading);
    if (reading.valid) return { reading, tries: attempt, rearmStatus };
    const why = clockStep ? `Docker VM clock step${forced ? `; test switch ${FORCE_ENV} also set` : ''}` : `forced by test switch ${FORCE_ENV}`;
    log(`[stop-flow] stop ${cycle} try ${attempt} discarded (${why}): ${invalidReasons.join('; ')}`
      + `${attempt <= MAX_RETRIES ? '; repeating' : `; no valid reading after ${attempt} tries`}`);
  }
  return { reading, tries: MAX_RETRIES + 1, rearmStatus };
}

/** The test switch's value (`2,4`) → the cycles it forces, a Set */
export function forcedCycles(value) {
  return new Set(String(value ?? '').split(',').map((s) => Number(s.trim())).filter(Boolean));
}

/**
 * The run's readings + the test switch's raw value → summary.json `stopDiscards`: readings discarded for a
 * clock step and by the switch, and whether the switch was set (any non-empty value; then `note` too).
 */
export function discardSummary(stops, switchValue) {
  const discarded = stops.filter((s) => s.valid === false);
  const value = String(switchValue ?? '').trim();
  return {
    clockStep: discarded.filter((s) => s.discardedBy === 'clock step').length,
    testSwitch: discarded.filter((s) => s.discardedBy === 'test switch').length,
    testSwitchSet: value !== '',
    ...(value ? { testSwitchValue: value, note: FORCED_NOTE } : {}),
  };
}

/** The run's final PASS/FAIL headline, which says so in words when the test switch was set */
export function stopHeadline(headline, stopDiscards) {
  return stopDiscards?.testSwitchSet ? `${headline}; ${FORCED_NOTE}` : headline;
}

/**
 * Component: E2E stop flow tests (node:test, host-run): Docker events + FinishedAt + container logs → the
 * container's and the app's own stop times
 * Documentation: documentation/testing/e2e-harness.md
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPEAT_HOOK, parseStopEvents, parseStopLogs, rfc3339Ns, runRepeatHook } from '../stop-flow.mjs';
import {
  GAP_LIMIT_SECONDS, MAX_RETRIES, PROBE_EXEC_LIMIT_SECONDS, SKEW_BACKWARD_BASE_SECONDS, SKEW_BACKWARD_RATE, SKEW_FORWARD_SECONDS,
  FORCED_NOTE, classifyStop, clockSkew, discardSummary, forcedCycles, stopHeadline, stopWithRetries,
} from '../stop-clock.mjs';

const ID = 'a1b2c3d4e5f6';
const FULL = `${ID}${'0'.repeat(52)}`;
const OTHER = `ffffffffffff${'0'.repeat(52)}`;
// The stream's format ends with the signal attribute: 15 on the stop's kill, empty on a die
const line = (ns, action, actor = FULL, signal = action === 'kill' ? '15' : '') => `${ns} ${actor} ${action} ${signal}`;
// 2026-11-10T01:17:58Z in Unix nanoseconds, and an inspect-style time n ns after it
const BASE = 1794273478000000000n;
const at = (offsetNs) => `${BASE + BigInt(offsetNs)}`;
const finished = (offsetNs) => {
  const ns = BASE + BigInt(offsetNs);
  return `${new Date(Number(ns / 1_000_000n)).toISOString().slice(0, 19)}.${String(ns % 1_000_000_000n).padStart(9, '0')}Z`;
};

test('rfc3339Ns: nanosecond precision, offsets, zero time and junk', () => {
  assert.equal(rfc3339Ns('2026-11-10T01:17:58.627665665Z'), BASE + 627665665n);
  assert.equal(rfc3339Ns('2026-11-10T01:17:58.5Z'), BASE + 500000000n);
  assert.equal(rfc3339Ns('2026-11-10T01:17:58Z'), BASE);
  assert.equal(rfc3339Ns('2026-11-10T02:17:58.1+01:00'), BASE + 100000000n);
  assert.equal(rfc3339Ns('0001-01-01T00:00:00Z'), null, "Docker's zero time");
  assert.equal(rfc3339Ns(''), null);
  assert.equal(rfc3339Ns('Error: no such object'), null);
});

test('kill then exit: signal to exit from daemon times; the die (logged after) is recorded apart', () => {
  // The die can trail the exit by seconds on a busy host (seen: about 4.7 s); only the exit counts
  const r = parseStopEvents([line(at(627665665), 'kill'), line(at(12_100_000_000), 'die')].join('\n'), ID, finished(7_000_000_000));
  assert.equal(r.seconds, 6.372);
  assert.equal(r.killToDieSeconds, 11.472);
  assert.deepEqual(r.events, [`${at(627665665)} kill 15`, `${at(12_100_000_000)} die`]);
  assert.equal(r.killNs, BASE + 627665665n);
});

test("SIGTERM then Docker's follow-up SIGKILL: timed from the SIGTERM", () => {
  const r = parseStopEvents([
    line(at(1_000_000_000), 'kill'), line(at(11_000_000_000), 'kill', FULL, '9'), line(at(11_600_000_000), 'die'),
  ].join('\r\n'), ID, finished(11_500_000_000));
  assert.equal(r.seconds, 10.5);
  assert.equal(r.killToDieSeconds, 10.6);
  assert.deepEqual(r.events.slice(0, 2), [`${at(1_000_000_000)} kill 15`, `${at(11_000_000_000)} kill 9`]);
});

test('only the follow-up SIGKILL in the window (SIGTERM unseen): null, never the later kill', () => {
  const r = parseStopEvents([line(at(11_000_000_000), 'kill', FULL, '9'), line(at(11_600_000_000), 'die')].join('\n'), ID, finished(11_500_000_000));
  assert.equal(r.seconds, null);
  assert.equal(r.killToDieSeconds, null);
  assert.equal(r.killNs, null);
  assert.equal(parseStopEvents(`${at(1_000_000_000)} ${FULL} kill`, ID, finished(2_000_000_000)).seconds, null, 'kill without a signal attribute');
});

test('a kill exactly at FinishedAt counts (0 s); one ns after it does not', () => {
  assert.equal(parseStopEvents(line(at(2_000_000_000), 'kill'), ID, finished(2_000_000_000)).seconds, 0);
  assert.equal(parseStopEvents(line(at(2_000_000_001), 'kill'), ID, finished(2_000_000_000)).seconds, null);
});

test('stream lines for other actions (the exec_die that shows the stream is live) are ignored', () => {
  const r = parseStopEvents([line(at(500_000_000), 'exec_die'), line(at(1_000_000_000), 'kill')].join('\n'), ID, finished(1_800_000_000));
  assert.equal(r.seconds, 0.8);
  assert.deepEqual(r.events, [`${at(1_000_000_000)} kill 15`]);
});

test('no events, no kill, or no exit time: null, never a guess', () => {
  assert.deepEqual(parseStopEvents('', ID, finished(1)), { seconds: null, killToDieSeconds: null, killNs: null, events: [] });
  assert.equal(parseStopEvents(undefined, ID, finished(1)).seconds, null);
  assert.equal(parseStopEvents('Error response from daemon: no such container', ID, finished(1)).seconds, null);
  assert.equal(parseStopEvents(line(at(5), 'die'), ID, finished(1)).seconds, null, 'die without kill');
  const noExit = [line(at(1), 'kill'), line(at(2_000_000_000), 'die')].join('\n');
  assert.equal(parseStopEvents(noExit, ID, '').seconds, null, 'FinishedAt unread');
  assert.equal(parseStopEvents(noExit, ID, '0001-01-01T00:00:00Z').seconds, null, 'never exited');
  const r = parseStopEvents(line(at(1_000_000_000), 'kill'), ID, finished(2_500_000_000));
  assert.equal(r.seconds, 1.5, 'kill + exit time is enough');
  assert.equal(r.killToDieSeconds, null, 'die not read');
  assert.equal(parseStopEvents(line(at(3_000_000_000), 'kill'), ID, finished(2_000_000_000)).seconds, null, 'kill after the exit');
});

test('events for another container are ignored', () => {
  const r = parseStopEvents([
    line(at(1_000_000_000), 'kill', OTHER), line(at(2_000_000_000), 'kill'), line(at(3_000_000_000), 'die', OTHER),
    line(at(4_600_000_000), 'die'),
  ].join('\n'), ID, finished(4_500_000_000));
  assert.equal(r.seconds, 2.5);
  assert.equal(r.killToDieSeconds, 2.6);
  assert.deepEqual(r.events, [`${at(2_000_000_000)} kill 15`, `${at(4_600_000_000)} die`]);
  const others = [line(at(1), 'kill', OTHER), line(at(2), 'die', OTHER)].join('\n');
  assert.equal(parseStopEvents(others, ID, finished(2)).seconds, null);
  assert.equal(parseStopEvents([line(at(1), 'kill'), line(at(2), 'die')].join('\n'), '', finished(2)).seconds, null, 'empty id matches nothing');
});

test('an earlier stop in the window: only the kill after its die counts; out-of-order lines sorted', () => {
  const r = parseStopEvents([
    line(at(9_100_000_000), 'die'), line(at(1_000_000_000), 'kill'), line(at(2_000_000_000), 'die'), line(at(7_000_000_000), 'kill'),
  ].join('\n'), ID, finished(9_000_000_000));
  assert.equal(r.seconds, 2);
  assert.equal(r.killToDieSeconds, 2.1);
});

// `docker logs --timestamps` lines: the daemon's receive time (RFC 3339, trailing zeros trimmed), then the line
const logLine = (offsetNs, text) => `${finished(offsetNs).replace(/\.?0+Z$/, 'Z')} ${text}`;
const KILL = BASE + 1_000_000_000n;
const CKPT = 'LOG:  checkpoint complete: wrote 146 buffers (0.9%); write=0.311 s, sync=3.025 s, total=3.769 s; sync files=53';

test('app part: the stop signal to the first `[App] node exited` after it; PostgreSQL shutdown checkpoint total', () => {
  const stdout = [
    logLine(200_000_000, '[App] node exited (status 137)'), // a crash earlier in this start
    logLine(1_050_000_000, '[INFO] [Shutdown] SIGTERM received'),
    logLine(1_880_000_000, '[App] node exited (status 0)'),
    logLine(1_900_000_000, '2026-11-10 01:18:00,000 INFO stopped: app (exit status 0)'),
  ];
  const stderr = [
    logLine(100_000_000, `2026-11-10 01:17:58.100 UTC [420] ${CKPT.replace('3.769', '0.050')}`), // periodic, before the stop
    logLine(2_000_000_000, '2026-11-10 01:18:00.000 UTC [420] LOG:  checkpoint starting: shutdown immediate'),
    logLine(5_770_000_000, `..2026-11-10 01:18:03.770 UTC [420] ${CKPT}`),
  ];
  const r = parseStopLogs(`${stdout.join('\n')}\n${stderr.join('\r\n')}`, KILL);
  assert.equal(r.appSeconds, 0.88);
  assert.match(r.appLine, /node exited \(status 0\)$/);
  assert.equal(r.pgCheckpointSeconds, 3.769);
});

test('app part missing: no line after the kill (only one from an earlier start), no kill, or no logs → null', () => {
  const earlier = [logLine(200_000_000, '[App] node exited (status 0)'), logLine(900_000_000, '[INFO] Server ready')].join('\n');
  assert.deepEqual(parseStopLogs(earlier, KILL), { appSeconds: null, appLine: null, pgCheckpointSeconds: null });
  assert.equal(parseStopLogs(logLine(3_000_000_000, '[App] node exited (status 0)'), null).appSeconds, null, 'kill unseen');
  assert.equal(parseStopLogs('', KILL).appSeconds, null);
  assert.equal(parseStopLogs('[App] node exited (status 0)', KILL).appSeconds, null, 'line without a timestamp');
  const noCkptEnd = [logLine(1_500_000_000, '[App] node exited (status 0)'), logLine(2_000_000_000, 'LOG:  checkpoint starting: shutdown immediate')];
  const r = parseStopLogs(noCkptEnd.join('\n'), KILL);
  assert.equal(r.appSeconds, 0.5);
  assert.equal(r.pgCheckpointSeconds, null, 'checkpoint never completed');
});

test('app part: a line received exactly at the kill counts; the frozen-node watchdog stop reads its 6 s', () => {
  assert.equal(parseStopLogs(logLine(1_000_000_000, '[App] node exited (status 0)'), KILL).appSeconds, 0);
  const frozen = [
    logLine(7_180_000_000, '[App] node did not stop within 6s, sending SIGKILL'),
    logLine(7_190_000_000, '[App] node exited (status 137)'),
  ].join('\n');
  assert.equal(parseStopLogs(frozen, KILL).appSeconds, 6.19);
});

// Readings of the 2026-12-09 release-check runs (stop/stop-<n>.json): run 1 held VM clock steps, run 2 none
const RUN1 = [
  { cycle: 1, stopSeconds: 1.81, killToDieSeconds: 4.28 },
  { cycle: 2, stopSeconds: 5.97, killToDieSeconds: 8.094 },
  { cycle: 3, stopSeconds: 6.85, killToDieSeconds: 6.188 },
  { cycle: 4, stopSeconds: 7.86, killToDieSeconds: 9.834 },
];
const RUN2 = [
  { cycle: 1, stopSeconds: 2.45, killToDieSeconds: 2.117 },
  { cycle: 2, stopSeconds: 6.17, killToDieSeconds: 5.514 },
  { cycle: 3, stopSeconds: 6.2, killToDieSeconds: 6.067 },
  { cycle: 4, stopSeconds: 8.12, killToDieSeconds: 7.31 },
];

test('classifyStop on the real readings: kill → die above the CLI time is a clock step; the rest are valid', () => {
  assert.deepEqual(RUN1.map((r) => classifyStop(r).valid), [false, false, true, false]);
  assert.deepEqual(RUN2.map((r) => classifyStop(r).valid), [true, true, true, true]);
  assert.match(classifyStop(RUN1[1]).reasons[0], /kill → die 8\.094 s \(VM clock\) > docker CLI 5\.97 s \(host clock\)/);
  assert.deepEqual(classifyStop(RUN2[2]).reasons, []);
});

test('classifyStop: the gap limit allows the CLI rounding only; unread values give no evidence', () => {
  assert.equal(classifyStop({ stopSeconds: 6.2, killToDieSeconds: 6.2 + GAP_LIMIT_SECONDS }).valid, true);
  assert.equal(classifyStop({ stopSeconds: 6.2, killToDieSeconds: 6.26 }).valid, false);
  assert.equal(classifyStop({ stopSeconds: 6.2, killToDieSeconds: null }).valid, true);
  assert.equal(classifyStop({ stopSeconds: 6.2, killToDieSeconds: 9, clock: null }).valid, false);
});

test('classifyStop: the clock probe catches forward and backward steps the gap misses', () => {
  const clean = { stopSeconds: 6.2, killToDieSeconds: 5.8 };
  // Clean window on a drifting VM: 10 % slow over 7 s reads -0.7 s
  assert.equal(classifyStop({ ...clean, clock: { skewSeconds: -0.7, hostSeconds: 7 } }).valid, true);
  assert.equal(classifyStop({ ...clean, clock: { skewSeconds: 0.2, hostSeconds: 7 } }).valid, true, 'VM not drifting');
  // +2.7 s step in a 7 s window: 2.7 - 0.7
  const fwd = classifyStop({ ...clean, clock: { skewSeconds: 2.0, hostSeconds: 7 } });
  assert.equal(fwd.valid, false);
  assert.match(fwd.reasons[0], /forward step/);
  // -8.085 s step: the gap reads far below normal, the probe far below the drift floor
  const back = classifyStop({ stopSeconds: 6.2, killToDieSeconds: 0, clock: { skewSeconds: -8.8, hostSeconds: 7 } });
  assert.equal(back.valid, false);
  assert.match(back.reasons[0], /backward step/);
  const floor = -(SKEW_BACKWARD_BASE_SECONDS + SKEW_BACKWARD_RATE * 7);
  assert.equal(classifyStop({ ...clean, clock: { skewSeconds: floor + 0.01, hostSeconds: 7 } }).valid, true);
  assert.equal(classifyStop({ ...clean, clock: { skewSeconds: floor - 0.01, hostSeconds: 7 } }).valid, false);
  assert.equal(classifyStop({ ...clean, clock: { skewSeconds: SKEW_FORWARD_SECONDS + 0.01, hostSeconds: 7 } }).valid, false);
  assert.equal(classifyStop({ ...RUN1[1], clock: { skewSeconds: 2.2, hostSeconds: 6.3 } }).reasons.length, 2, 'both signals');
});

test('clockSkew: VM elapsed minus host elapsed; an unread or slow probe gives null', () => {
  const p = (vmMs, hostS, execSeconds = 0.2) => ({ vmMs, hostNs: BigInt(Math.round(hostS * 1e9)), execSeconds });
  assert.deepEqual(clockSkew(p(1_000_000, 100), p(1_009_700, 107)), { skewSeconds: 2.7, hostSeconds: 7 });
  assert.deepEqual(clockSkew(p(1_000_000, 100), p(1_006_300, 107)), { skewSeconds: -0.7, hostSeconds: 7 });
  assert.equal(clockSkew(null, p(1, 1)), null);
  assert.equal(clockSkew(p(NaN, 100), p(1, 107)), null, 'probe output unread');
  assert.equal(clockSkew(p(1, 100), p(2, 107, PROBE_EXEC_LIMIT_SECONDS + 0.1)), null, 'exec too slow to place');
});

test('clockSkew: a probe exec over 0.5 s is not evidence', () => {
  const p = (vmMs, hostS, execSeconds) => ({ vmMs, hostNs: BigInt(Math.round(hostS * 1e9)), execSeconds });
  assert.equal(PROBE_EXEC_LIMIT_SECONDS, 0.5);
  assert.deepEqual(clockSkew(p(1_000_000, 100, 0.5), p(1_006_300, 107, 0.5)), { skewSeconds: -0.7, hostSeconds: 7 });
  assert.equal(clockSkew(p(1_000_000, 100, 0.51), p(1_006_300, 107, 0.2)), null, 'before too slow');
  assert.equal(clockSkew(p(1_000_000, 100, 0.2), p(1_006_300, 107, 0.6)), null, 'after too slow');
});

/**
 * A fake stop: returns the given readings in turn; logs and rearm calls are recorded, and so is each try's
 * repeat verdict (what the stop flow asks right after the start: run the repeat hook?) in the order of
 * events, so a hook is seen to come before the rearm phase it serves
 */
function fakeFlow(readings, opts = {}) {
  const calls = { stops: 0, rearms: [], records: [], logs: [], repeats: [], order: [] };
  return {
    calls,
    run: () => stopWithRetries({
      cycle: 2,
      stopOnce: async (repeats) => {
        const r = readings[calls.stops++];
        const hook = repeats(r);
        calls.repeats.push(hook);
        calls.order.push(`stop ${calls.stops}${hook ? ' + hook' : ''}`);
        return r;
      },
      rearm: async (attempt) => { calls.rearms.push(attempt); calls.order.push(`rearm ${attempt}`); return opts.rearmStatus ?? 0; },
      record: (r) => calls.records.push(r),
      log: (l) => calls.logs.push(l),
      forceInvalid: opts.forceInvalid,
    }),
  };
}
const PASS = RUN2[1];
const FAIL_VALID = { stopSeconds: 7.9, killToDieSeconds: 7.4, appStopSeconds: 6.9 }; // over the 6 s limit, no step
const STEPPED = RUN1[1];

test('stopWithRetries: a valid passing reading ends the cycle at once', async () => {
  const f = fakeFlow([PASS]);
  const r = await f.run();
  assert.equal(r.tries, 1);
  assert.equal(r.reading.valid, true);
  assert.deepEqual(f.calls.rearms, []);
  assert.deepEqual(f.calls.logs, []);
});

test('stopWithRetries: invalid then valid passing → discarded reading kept, rearmed, repeated', async () => {
  const f = fakeFlow([STEPPED, PASS]);
  const r = await f.run();
  assert.equal(r.tries, 2);
  assert.equal(r.reading.valid, true);
  assert.equal(r.reading.attempt, 2);
  assert.deepEqual(f.calls.rearms, [2]);
  assert.deepEqual(f.calls.records.map((x) => [x.attempt, x.valid, x.stopSeconds, x.killToDieSeconds]), [[1, false, 5.97, 8.094], [2, true, 6.17, 5.514]]);
  assert.equal(f.calls.logs.length, 1);
  assert.match(f.calls.logs[0], /^\[stop-flow\] stop 2 try 1 discarded \(Docker VM clock step\): kill → die 8\.094 s .*; repeating$/);
});

test('stopWithRetries: invalid then valid failing → the failing reading is final, never retried', async () => {
  const f = fakeFlow([STEPPED, FAIL_VALID, PASS]);
  const r = await f.run();
  assert.equal(r.tries, 2);
  assert.equal(r.reading.valid, true);
  assert.equal(r.reading.appStopSeconds, 6.9);
  assert.equal(f.calls.stops, 2, 'no third stop');
});

test('stopWithRetries: all invalid → 1 + 3 tries, then the last (invalid) reading names the clock step', async () => {
  const f = fakeFlow([STEPPED, STEPPED, STEPPED, STEPPED, PASS], { rearmStatus: 1 });
  const r = await f.run();
  assert.equal(r.tries, MAX_RETRIES + 1);
  assert.equal(f.calls.stops, 4);
  assert.equal(r.reading.valid, false);
  assert.deepEqual(f.calls.rearms, [2, 3, 4]);
  assert.equal(r.rearmStatus, 1, 'a failed rearm phase is reported');
  assert.match(f.calls.logs.at(-1), /try 4 discarded \(Docker VM clock step\).*; no valid reading after 4 tries$/);
});

test('stopWithRetries: forceInvalid marks only the first try invalid, logged as forced by the switch, never as a clock step', async () => {
  const f = fakeFlow([PASS, PASS], { forceInvalid: true });
  const r = await f.run();
  assert.equal(r.tries, 2);
  assert.deepEqual(f.calls.records.map((x) => [x.valid, x.discardedBy]), [[false, 'test switch'], [true, undefined]]);
  assert.deepEqual(f.calls.records[0].invalidReasons, ['forced invalid (RMAB_E2E_STOP_FORCE_INVALID)']);
  assert.equal(f.calls.logs.length, 1);
  assert.match(f.calls.logs[0], /^\[stop-flow\] stop 2 try 1 discarded \(forced by test switch RMAB_E2E_STOP_FORCE_INVALID\): forced invalid/);
  assert.doesNotMatch(f.calls.logs[0], /clock step/);
});

test('stopWithRetries: a forced try that also held a clock step counts as a clock step', async () => {
  const f = fakeFlow([STEPPED, PASS], { forceInvalid: true });
  await f.run();
  assert.equal(f.calls.records[0].discardedBy, 'clock step');
  assert.match(f.calls.logs[0], /discarded \(Docker VM clock step; test switch RMAB_E2E_STOP_FORCE_INVALID also set\): kill → die 8\.094 s/);
  assert.equal(f.calls.records[1].discardedBy, undefined);
});

test('discardSummary + stopHeadline: counts by cause, the switch recorded, and the final line says so in words', async () => {
  const forced = fakeFlow([PASS, STEPPED, PASS], { forceInvalid: true });
  await forced.run(); // try 1 forced, try 2 clock step, try 3 valid
  const withSwitch = discardSummary(forced.calls.records, ' 2,4 ');
  assert.deepEqual(withSwitch, {
    clockStep: 1, testSwitch: 1, testSwitchSet: true, testSwitchValue: '2,4',
    note: 'test switch RMAB_E2E_STOP_FORCE_INVALID was set: not a release reading',
  });
  assert.equal(stopHeadline('PASS', withSwitch), 'PASS; test switch RMAB_E2E_STOP_FORCE_INVALID was set: not a release reading');
  assert.equal(stopHeadline('FAIL', withSwitch), 'FAIL; test switch RMAB_E2E_STOP_FORCE_INVALID was set: not a release reading');
  // Set to cycles this run never reaches: still set, nothing discarded by it
  assert.deepEqual(discardSummary([{ valid: true }], '9'), {
    clockStep: 0, testSwitch: 0, testSwitchSet: true, testSwitchValue: '9', note: FORCED_NOTE,
  });
  const plain = fakeFlow([STEPPED, PASS]);
  await plain.run();
  const noSwitch = discardSummary(plain.calls.records, undefined);
  assert.deepEqual(noSwitch, { clockStep: 1, testSwitch: 0, testSwitchSet: false });
  assert.deepEqual(discardSummary([], ''), { clockStep: 0, testSwitch: 0, testSwitchSet: false });
  assert.equal(stopHeadline('PASS', noSwitch), 'PASS');
  assert.equal(stopHeadline('PASS', undefined), 'PASS', 'not a stop run');
  assert.deepEqual([...forcedCycles(' 2, 4,x,0 ')], [2, 4]);
});

test('stopWithRetries: the repeat hook is asked for only when the try is discarded and another follows, before its rearm', async () => {
  const once = fakeFlow([PASS]);
  await once.run();
  assert.deepEqual(once.calls.repeats, [false], 'valid reading: no hook');
  const stepped = fakeFlow([STEPPED, PASS]);
  await stepped.run();
  assert.deepEqual(stepped.calls.order, ['stop 1 + hook', 'rearm 2', 'stop 2']);
  const all = fakeFlow([STEPPED, STEPPED, STEPPED, STEPPED]);
  await all.run();
  assert.deepEqual(all.calls.repeats, [true, true, true, false], 'the last try is final: merges run free for the next phase');
  // Verdict before the start = verdict recorded after it, for every try
  assert.deepEqual(all.calls.repeats, all.calls.records.map((r) => !r.valid && r.attempt <= MAX_RETRIES));
  const failing = fakeFlow([STEPPED, FAIL_VALID]);
  await failing.run();
  assert.deepEqual(failing.calls.repeats, [true, false], 'a valid failing reading is final');
});

test('stopWithRetries: the test switch asks for the hook on its forced first try only', async () => {
  const f = fakeFlow([PASS, PASS], { forceInvalid: true });
  await f.run();
  assert.deepEqual(f.calls.order, ['stop 1 + hook', 'rearm 2', 'stop 2']);
  // The verdict reads only what is known before the start (stop and kill → die times, clock probe)
  const early = [];
  await stopWithRetries({
    cycle: 1, forceInvalid: false, record: () => {}, log: () => {}, rearm: async () => 0,
    stopOnce: async (repeats) => {
      early.push(repeats({ stopSeconds: STEPPED.stopSeconds, killToDieSeconds: STEPPED.killToDieSeconds, clock: null }));
      early.push(repeats({ stopSeconds: 6.2, killToDieSeconds: 5.8, clock: { skewSeconds: 2.0, hostSeconds: 7 } }));
      early.push(repeats({ stopSeconds: 6.2, killToDieSeconds: 5.8, clock: { skewSeconds: -0.7, hostSeconds: 7 } }));
      return PASS;
    },
  });
  assert.deepEqual(early, [true, true, false], 'gap step, probe step, clean');
});

test('runRepeatHook: runs the spec-left script in the rmab container if present; ran | none | failed', () => {
  const seen = [];
  const exec = (out) => (args) => { seen.push(args); return out; };
  assert.equal(runRepeatHook('abc', exec('ran')), 'ran');
  assert.deepEqual(seen[0].slice(0, 4), ['exec', 'abc', 'sh', '-c']);
  assert.equal(seen[0][4], `if [ -f ${REPEAT_HOOK} ]; then bash ${REPEAT_HOOK} && echo ran; else echo none; fi`);
  assert.equal(REPEAT_HOOK, '/tmp/e2e-repeat-hook.sh', 'same path as 216-merge-hold.ts holdMergesOnRepeat');
  assert.equal(runRepeatHook('abc', exec('none\n')), 'none', 'no hook left (540-stop)');
  assert.equal(runRepeatHook('abc', exec('')), 'failed', 'exec failed or the hook exited non-zero');
  assert.equal(runRepeatHook('abc', exec(undefined)), 'failed');
  assert.equal(runRepeatHook('abc', exec('Error response from daemon: container is not running')), 'failed');
});

/**
 * Component: E2E regression #629a helpers (import queue cap: generated books, queue samples, Bull access, logs)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Everything acts inside the stack's own containers through run.mjs's exec bridge (untainted runs
 * only). Audio is generated pink noise (ffmpeg lavfi), about 12.5 min of MP3 per long book, so a
 * held merge is still running. Bull is reached the way library-delete-helpers.ts does it: node with
 * the app's own `bull` in /app. Queue names and the `organize-<jobs row id>` Bull id are the
 * #629a contract (plan-629a-v2 sections 1 and 4). 669-job-row-status.spec.ts reuses the Bull and
 * `jobs` row readers (`waitBull`, `jobRows`, `importRows`, `seededRequests`).
 */

import { stackLogsSync, waitFor } from '../../lib/harness';
import { adminUserId } from './library-delete-helpers';
import { asApp, psql, q, sh, sqlStr } from './434-helpers';

export const MAIN_QUEUE = 'audiobook-jobs';
export const ORGANIZE_QUEUE = 'audiobook-organize';
export const ORGANIZE_CAP = 2;
export const organizeBullId = (rowId: string) => `organize-${rowId}`;

export const RUN = `run-${Date.now().toString(36)}`;
/** Per-spec root on the downloads volume; `sub` keeps two specs on one stack apart. */
export const rootFor = (sub: string) => `/downloads/e2e-629a/${sub}/${RUN}`;

export const TRACK_SECONDS = [240, 250, 260];
export const TOTAL_SECONDS = TRACK_SECONDS.reduce((a, b) => a + b, 0);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** MP3 chapters of pink noise in `dir`, owned by the app user (`seconds` per track). */
export function genMp3(dir: string, seconds: number[] = TRACK_SECONDS, seed = 629) {
  asApp([
    `mkdir -p ${q(dir)}`,
    ...seconds.map((s, i) =>
      `ffmpeg -nostdin -loglevel error -f lavfi -i ${q(`anoisesrc=d=${s}:c=pink:a=0.3:seed=${seed + i}`)} -ac 1 -ar 44100 -c:a libmp3lame -b:a 128k -y ${q(`${dir}/Chapter ${String(i + 1).padStart(2, '0')}.mp3`)}`),
  ].join('\n'));
}

/** Copy a generated book folder (cheaper than generating each book). */
export function copyBook(from: string, to: string) {
  asApp(`mkdir -p ${q(to.slice(0, to.lastIndexOf('/')))}\ncp -r ${q(from)} ${q(to)}`);
}

export interface QueueSample {
  t: number;
  /** concat ffmpeg processes stopped (held) and running. */
  heldConcat: number;
  runningConcat: number;
  /** bull:audiobook-organize:<list> lengths. */
  active: number;
  waiting: number;
  delayed: number;
  /** organize_files rows reading `active` among the watched ones. */
  activeRows: number;
}

/** One sample of the import queue (one container call for processes and Redis, one psql). */
export function sampleQueue(rowsWhere: string): QueueSample {
  const out = sh(`h=0; r=0
for d in /proc/[0-9]*; do
  read -r c < "$d/comm" 2>/dev/null || continue
  [ "$c" = ffmpeg ] || continue
  case "$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null)" in
    *concat*) if [ "$(awk '{print $3}' "$d/stat" 2>/dev/null)" = T ]; then h=$((h+1)); else r=$((r+1)); fi ;;
  esac
done
echo "$h $r $(redis-cli LLEN bull:${ORGANIZE_QUEUE}:active) $(redis-cli LLEN bull:${ORGANIZE_QUEUE}:wait) $(redis-cli ZCARD bull:${ORGANIZE_QUEUE}:delayed)"`).trim();
  const [heldConcat, runningConcat, active, waiting, delayed] = out.split(/\s+/).map(Number);
  const activeRows = Number(psql(`select count(*) from jobs where type = 'organize_files' and status = 'active' and ${rowsWhere}`));
  return { t: Date.now(), heldConcat, runningConcat, active, waiting, delayed, activeRows };
}

/** Sample every `everyMs` into `into` until `done(sample)` is true (returns that sample) or the timeout. */
export async function sampleUntil(
  into: QueueSample[],
  rowsWhere: string,
  done: (s: QueueSample) => boolean,
  { timeoutMs, everyMs = 1_000, what }: { timeoutMs: number; everyMs?: number; what: string }
): Promise<QueueSample> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = sampleQueue(rowsWhere);
    into.push(s);
    if (done(s)) return s;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; last sample ${JSON.stringify(s)}`);
    await sleep(everyMs);
  }
}

/** Run a node script inside the rmab container with the app's `bull` (last stdout line, JSON). */
function bullScript<T>(body: string): T {
  const js = `const Q=require('bull');const url=process.env.REDIS_URL||'redis://127.0.0.1:6379';(async()=>{${body}})().then(r=>{console.log(JSON.stringify(r));process.exit(0)}).catch(e=>{console.error(e);process.exit(1)});`;
  const line = sh(`cd /app && node -e ${q(js)}`).trim().split('\n').pop() || 'null';
  return JSON.parse(line) as T;
}

export interface BullJobInfo {
  id: string;
  name: string;
  state: string;
  priority: number | null;
  attemptsMade: number;
  data: Record<string, unknown>;
}

/** Jobs of a queue in the given states (Bull state names), with name, state and data. */
export function bullJobs(queue: string, states = ['waiting', 'active', 'delayed', 'paused', 'completed', 'failed']): BullJobInfo[] {
  return bullScript<BullJobInfo[]>(
    `const q=new Q(${JSON.stringify(queue)},url);const out=[];for(const s of ${JSON.stringify(states)}){for(const j of await q.getJobs([s])){if(j)out.push({id:String(j.id),name:j.name,state:s,priority:j.opts&&j.opts.priority!=null?j.opts.priority:null,attemptsMade:j.attemptsMade||0,data:j.data||{}});}}await q.close();return out;`
  );
}

/** Promote delayed jobs now (`job.promote()`); returns the ids promoted. */
export function promoteJobs(queue: string, ids: string[]): string[] {
  return bullScript<string[]>(
    `const q=new Q(${JSON.stringify(queue)},url);const done=[];for(const id of ${JSON.stringify(ids)}){const j=await q.getJob(id);if(j&&(await j.getState())==='delayed'){await j.promote();done.push(id);}}await q.close();return done;`
  );
}

/**
 * Add one job to a queue with exactly these options (a fresh Queue has no default job options, so
 * pass attempts/backoff as the app's queue would). Without `jobId` the id is Bull's own counter.
 */
export function addBullJob(queue: string, name: string, data: Record<string, unknown>, opts: Record<string, unknown>): string {
  return bullScript<string>(
    `const q=new Q(${JSON.stringify(queue)},url);const j=await q.add(${JSON.stringify(name)},${JSON.stringify(data)},${JSON.stringify(opts)});await q.close();return String(j.id);`
  );
}

/** Add several jobs in one script, all adds started together (Promise.all); returns their ids. */
export function addBullJobsTogether(queue: string, jobs: { name: string; data: Record<string, unknown>; opts: Record<string, unknown> }[]): string[] {
  return bullScript<string[]>(
    `const q=new Q(${JSON.stringify(queue)},url);const js=await Promise.all(${JSON.stringify(jobs)}.map(j=>q.add(j.name,j.data,j.opts)));await q.close();return js.map(j=>String(j.id));`
  );
}

export interface BullJobDetail {
  id: string;
  state: string | null;
  priority: number | null;
  attemptsMade: number;
  processedOn: number | null;
  finishedOn: number | null;
  returnvalue: unknown;
  failedReason: string | null;
}

/** Bull's own record of these jobs (state, when taken and finished, result); a missing job reads state null. */
export function bullJobDetails(queue: string, ids: string[]): BullJobDetail[] {
  return bullScript<BullJobDetail[]>(
    `const q=new Q(${JSON.stringify(queue)},url);const out=[];for(const id of ${JSON.stringify(ids)}){const j=await q.getJob(id);out.push(j?{id,state:await j.getState(),priority:j.opts&&j.opts.priority!=null?j.opts.priority:null,attemptsMade:j.attemptsMade||0,processedOn:j.processedOn||null,finishedOn:j.finishedOn||null,returnvalue:j.returnvalue===undefined?null:j.returnvalue,failedReason:j.failedReason||null}:{id,state:null,priority:null,attemptsMade:0,processedOn:null,finishedOn:null,returnvalue:null,failedReason:null});}await q.close();return out;`
  );
}

export const bullEnded = (d: BullJobDetail) => d.state === 'completed' || d.state === 'failed';

/** Poll `bullJobDetails` every second until `done` holds or the timeout; the last reading either way. */
export async function waitBull(queue: string, ids: string[], done: (d: BullJobDetail[]) => boolean, timeoutMs: number): Promise<BullJobDetail[]> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const d = bullJobDetails(queue, ids);
    if (done(d) || Date.now() > end) return d;
    await sleep(1_000);
  }
}

/** `redis-cli <args>` in the rmab container, trimmed. */
export const redis = (...args: string[]) => sh(`redis-cli ${args.map(q).join(' ')}`).trim();

/** An admin-owned audiobook request for a seeded book in the given status (shows on the admin's /requests). */
export function seededRequest(audiobookId: string, status: string, progress = 0): string {
  return psql(
    `insert into requests (id, user_id, audiobook_id, type, status, progress, created_at, updated_at)
     values (gen_random_uuid(), ${sqlStr(adminUserId())}, ${sqlStr(audiobookId)}, 'audiobook', ${sqlStr(status)}, ${progress}, now(), now()) returning id`
  ).split('\n')[0];
}

/** `n` admin-owned requests for one seeded book in the given status (one psql call); their ids. */
export function seededRequests(audiobookId: string, status: string, n: number): string[] {
  return psql(
    `insert into requests (id, user_id, audiobook_id, type, status, progress, created_at, updated_at)
     select gen_random_uuid(), ${sqlStr(adminUserId())}, ${sqlStr(audiobookId)}, 'audiobook', ${sqlStr(status)}, 0, now(), now()
     from generate_series(1, ${Math.trunc(n)}) returning id`
  ).split('\n').filter((line) => /^[0-9a-f-]{36}$/.test(line)); // psql -At still prints the "INSERT 0 n" tag
}

/** A request for a seeded book, written as manual import writes it before queueing (`processing`, 100). */
export const processingRequest = (audiobookId: string) => seededRequest(audiobookId, 'processing', 100);

/** The app queue's default job options (1.3.0 and the shared JOB_DEFAULT_OPTIONS), for jobs a spec adds itself. */
export const APP_JOB_OPTS = { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100, removeOnFail: 200 };

/** The import queue's unfinished jobs (waiting, active, delayed, paused): id and state, sorted by id. */
export function openOrganizeJobs(): { id: string; state: string }[] {
  return bullJobs(ORGANIZE_QUEUE, ['waiting', 'active', 'delayed', 'paused'])
    .map((j) => ({ id: j.id, state: j.state }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Import-log counts for one request: `Organizing: <title> by` (an import started) and `Request <id> completed successfully` (finished). */
export function importLineCounts(logText: string, requestId: string, title: string) {
  const lines = logText.split('\n');
  return {
    started: lines.filter((l) => l.includes(`Organizing: ${title} by`)).length,
    completed: lines.filter((l) => l.includes(`Request ${requestId} completed successfully`)).length,
  };
}

/**
 * An organize_files `jobs` row as 1.3.0's addJob writes it (pending, priority 8, 3 attempts), with
 * `bull_job_id` NULL; the caller writes the Bull id after the add, or leaves it NULL (the failed write).
 */
export function organizeRow(requestId: string, payload: Record<string, unknown>): string {
  return psql(
    `insert into jobs (id, bull_job_id, request_id, type, status, priority, payload, max_attempts, created_at, updated_at)
     values (gen_random_uuid(), null, ${sqlStr(requestId)}, 'organize_files', 'pending', 8, ${sqlStr(JSON.stringify(payload))}::jsonb, 3, now(), now()) returning id`
  ).split('\n')[0];
}

export interface OrganizeRow {
  id: string;
  requestId: string;
  status: string;
  bullJobId: string;
}

/** organize_files rows matching a SQL condition, oldest first (one JSON value per row). */
export function organizeRows(where: string): OrganizeRow[] {
  return psql(
    `select json_build_object('id', id, 'requestId', coalesce(request_id,''), 'status', status, 'bullJobId', coalesce(bull_job_id,''))::text
     from jobs where type = 'organize_files' and ${where} order by created_at, id`
  ).split('\n').filter(Boolean).map((l) => JSON.parse(l) as OrganizeRow);
}

/** Import rows for one request, each pointing at its own `organize-<row id>` before the add (as addImportJob writes them). */
export function importRows(requestId: string, payload: Record<string, unknown>, n: number): string[] {
  return Array.from({ length: n }, () => {
    const row = organizeRow(requestId, payload);
    psql(`update jobs set bull_job_id = ${sqlStr(organizeBullId(row))} where id = ${sqlStr(row)}`);
    return row;
  });
}

export interface JobRow {
  id: string;
  requestId: string;
  type: string;
  status: string;
  bullJobId: string;
  startedAt: string;
  completedAt: string;
  errorMessage: string;
}

/** `jobs` rows of any type matching a SQL condition, oldest first (empty strings for NULLs). */
export function jobRows(where: string): JobRow[] {
  return psql(
    `select json_build_object('id', id, 'requestId', coalesce(request_id,''), 'type', type, 'status', status,
       'bullJobId', coalesce(bull_job_id,''), 'startedAt', coalesce(started_at::text,''), 'completedAt', coalesce(completed_at::text,''),
       'errorMessage', coalesce(error_message,''))::text
     from jobs where ${where} order by created_at, id`
  ).split('\n').filter(Boolean).map((l) => JSON.parse(l) as JobRow);
}

export const requestStatus = (id: string) => psql(`select status from requests where id = ${sqlStr(id)}`);
export const DELIVERED = ['downloaded', 'available'];

/** Wait until every request is delivered (downloaded or available); the statuses either way. */
export async function waitDelivered(requestIds: string[], timeoutMs: number): Promise<Record<string, string>> {
  const read = () => Object.fromEntries(requestIds.map((id) => [id, requestStatus(id)]));
  try {
    return await waitFor('requests delivered', async () => {
      const s = read();
      return Object.values(s).every((v) => DELIVERED.includes(v)) ? s : null;
    }, { timeoutMs, intervalMs: 3_000 });
  } catch {
    return read();
  }
}

export interface LibraryCopy {
  folder: string;
  m4b: string[];
}

/** Library folders whose name holds the ASIN ({author}/{title} {asin}), and the .m4b files in each. */
export function libraryCopies(asin: string): LibraryCopy[] {
  const folders = sh(`find /media/audiobooks -mindepth 2 -maxdepth 2 -type d -name ${q(`*${asin}*`)} | sort`).split('\n').filter(Boolean);
  return folders.map((folder) => ({
    folder,
    m4b: sh(`find ${q(folder)} -type f -name '*.m4b' | sort`).split('\n').filter(Boolean),
  }));
}

/** rmab container log lines (this container only) holding `text`. */
export function logLines(text: string): string[] {
  return stackLogsSync('rmab').split('\n').filter((l) => l.includes(text));
}

/**
 * Component: Import Queue (organize_files on a Bull queue of its own, two at a time)
 * Documentation: documentation/backend/services/jobs.md
 *
 * Every job type on `audiobook-jobs` shares that queue's fetch loops, so a batch of
 * imports could take all of them at once (#629). Imports now run on
 * `audiobook-organize`, whose only processor runs ORGANIZE_CONCURRENCY at a time.
 * The old queue keeps one organize_files processor: a forwarder that moves an import
 * left there (queued before an upgrade, or injected by a script) onto the import queue.
 */

import { randomUUID } from 'crypto';
import Queue, { Job as BullJob, JobOptions } from 'bull';
import { prisma } from '../db';
import { RMABLogger } from '../utils/logger';
import type { JobPayload } from './job-queue.service';

const logger = RMABLogger.create('JobQueue');

export const MAIN_QUEUE_NAME = 'audiobook-jobs';
export const ORGANIZE_QUEUE_NAME = 'audiobook-organize';
/** Imports that may run at once (one fetch loop each on the import queue) */
export const ORGANIZE_CONCURRENCY = 2;
/** Priority of an import queued with none given (Bull: 1 is the highest) */
export const DEFAULT_IMPORT_PRIORITY = 8;
/** Bulk import and the scheduled retry: a lower number runs first in Bull, so a user's import (8) is taken before these */
export const BACKGROUND_IMPORT_PRIORITY = 9;

/** Options every job on both queues starts from */
export const JOB_DEFAULT_OPTIONS: JobOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: 100,
  removeOnFail: 200,
};

export interface OrganizeFilesPayload extends JobPayload {
  requestId: string;
  audiobookId: string;
  downloadPath: string;
  targetPath?: string; // Optional - not used by processor (reads from database config)
  cleanupSource?: boolean; // If true, delete source files after successful import
  selectedFiles?: string[]; // If set, only import these specific files from downloadPath
  downloadHistoryId?: string; // Set only for downloads RMAB completed; gates download cleanup (absent for manual/bulk import)
  importClaimed?: boolean; // Bull job data only (#679): true once its first run claimed the request, false again once it delivered it; never set by a door
}

const ORGANIZE_ID_PREFIX = 'organize-';

/**
 * Bull id of an import: `organize-<jobs row id>`. Bull's own ids count from 1 per queue, so
 * the new queue's would repeat numeric ids already stored in `jobs.bull_job_id`.
 */
export function organizeBullJobId(rowId: string): string {
  return `${ORGANIZE_ID_PREFIX}${rowId}`;
}

/** True for a Bull id that lives on the import queue */
export function isOrganizeBullJobId(bullJobId: string): boolean {
  return bullJobId.startsWith(ORGANIZE_ID_PREFIX);
}

/** Row statuses that mean a forwarded import has already run to its end */
const FINISHED_ROW_STATUSES = ['completed', 'failed', 'cancelled'];

export function createOrganizeQueue(redisUrl: string): Queue.Queue {
  const queue = new Queue(ORGANIZE_QUEUE_NAME, redisUrl, { defaultJobOptions: JOB_DEFAULT_OPTIONS });
  queue.setMaxListeners(20);
  return queue;
}

/**
 * Queue an import: the `jobs` row is created already holding its Bull id, so no write
 * follows the add (and no row is left with a NULL id when that write would fail).
 */
export async function addImportJob(
  organize: Queue.Queue,
  payload: OrganizeFilesPayload,
  options: JobOptions = { priority: DEFAULT_IMPORT_PRIORITY }
): Promise<string> {
  const rowId = randomUUID();
  const bullJobId = organizeBullJobId(rowId);
  await prisma.job.create({
    data: {
      id: rowId,
      bullJobId,
      requestId: payload.requestId || null,
      type: 'organize_files',
      status: 'pending',
      priority: options.priority || 0,
      payload,
      maxAttempts: options.attempts || 3,
    },
  });
  await organize.add('organize_files', { ...payload, jobId: rowId }, { ...options, jobId: bullJobId });
  return rowId;
}

/**
 * Move an organize_files job found on the main queue onto the import queue, once.
 * The row is re-pointed at the new Bull id before the add, so the main queue's
 * events for the old id (this forwarder completing) never touch it again; Bull
 * ignores an add whose id it already holds, so a rerun adds nothing new.
 */
export async function forwardLegacyOrganizeJob(
  job: BullJob<OrganizeFilesPayload>,
  organize: Queue.Queue
): Promise<{ forwardedTo: string }> {
  const rowId = job.data?.jobId;
  const newId = rowId ? organizeBullJobId(rowId) : `${ORGANIZE_ID_PREFIX}legacy-${job.id}`;

  // Without a row id there is nothing to re-point (an undefined id would be "no filter")
  let repointedNow = false;
  if (rowId) {
    const row = await prisma.job.findUnique({ where: { id: rowId }, select: { bullJobId: true, status: true } });
    if (row?.bullJobId === newId && FINISHED_ROW_STATUSES.includes(row.status)) {
      logger.info(`Legacy organize_files job ${job.id} was already forwarded as ${newId} and has finished`);
      return { forwardedTo: newId };
    }
    // A bare `not` skips NULL: the row whose post-add id write failed would stay pending forever
    const { count } = await prisma.job.updateMany({
      where: { id: rowId, OR: [{ bullJobId: null }, { bullJobId: { not: newId } }] },
      data: { bullJobId: newId, status: 'pending' },
    });
    repointedNow = count === 1;
  }

  try {
    await organize.add('organize_files', job.data, {
      jobId: newId,
      priority: job.opts?.priority ?? DEFAULT_IMPORT_PRIORITY,
      attempts: Math.max(1, (job.opts?.attempts ?? 3) - (job.attemptsMade ?? 0)),
    });
  } catch (addError) {
    // Point the row back at the legacy id, so the main queue's failed handler still finds it. Only when
    // this run re-pointed it: a row an earlier run forwarded belongs to that live import, so it stays
    if (rowId && repointedNow) {
      try {
        await prisma.job.updateMany({ where: { id: rowId, bullJobId: newId }, data: { bullJobId: String(job.id) } });
      } catch (restoreError) {
        logger.error(`Could not point job row ${rowId} back at legacy organize_files job ${job.id}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
      }
    }
    throw addError;
  }
  logger.info(`Forwarded legacy organize_files job ${job.id} to ${ORGANIZE_QUEUE_NAME} as ${newId} (request ${job.data?.requestId})`);
  return { forwardedTo: newId };
}

/** Import rows read per request: once this check guards every door, no newer row joins a queued one */
const RECENT_IMPORT_ROWS = 5;
/** The only Bull states that mean a job will not run again ('stuck', a read that raced a move, counts as queued) */
const DONE_STATES = ['completed', 'failed'];

/**
 * The Bull id of an import of this request that is waiting, delayed, active or paused, or null.
 * Reads the newest import rows whatever their row status (a row reads `failed` while Bull still
 * retries its job) and asks Bull about each: `organize-<row id>` on the import queue, and a
 * numeric 1.3.0 id still on the main queue (not forwarded yet). A job found there counts only when it
 * is an organize_files job for this request. Fails closed: an error from the
 * database, Redis or Bull reaches the caller and is never read as "not queued".
 */
export async function findQueuedImport(requestId: string, main: Queue.Queue, organize: Queue.Queue): Promise<string | null> {
  const rows = await prisma.job.findMany({
    where: { requestId, type: 'organize_files' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: RECENT_IMPORT_ROWS,
    select: { id: true, bullJobId: true },
  });
  for (const row of rows) {
    const lookups: Array<[Queue.Queue, string]> = [[organize, organizeBullJobId(row.id)]];
    if (row.bullJobId && !isOrganizeBullJobId(row.bullJobId)) lookups.push([main, row.bullJobId]);
    for (const [queue, bullJobId] of lookups) {
      const job = await queue.getJob(bullJobId);
      // After a Redis reset Bull's numeric ids start again: another job at that id is not this import
      if (!job || job.name !== 'organize_files' || job.data?.requestId !== requestId) continue;
      if (!DONE_STATES.includes(await job.getState())) return bullJobId;
    }
  }
  return null;
}

/**
 * Request id -> the Bull job importing it in this process. `copies` counts runs of that same job
 * (a stall replay while the first copy still runs keeps today's handling and is not refused).
 * `downloadPath` is the running job's folder, named when a job from another folder is refused.
 */
const runningImports = new Map<string, { bullJobId: string; downloadPath?: string; copies: number }>();

/**
 * Claim the request for this job: null when claimed, else the running entry of the different job
 * importing it here. Synchronous, so check and claim are one step
 */
function claimImportRun(requestId: string, bullJobId: string, downloadPath?: string): { downloadPath?: string } | null {
  const current = runningImports.get(requestId);
  if (current && current.bullJobId !== bullJobId) return current;
  if (current) current.copies++;
  else runningImports.set(requestId, { bullJobId, downloadPath, copies: 1 });
  return null;
}

function releaseImportRun(requestId: string, bullJobId: string): void {
  const current = runningImports.get(requestId);
  if (!current || current.bullJobId !== bullJobId) return;
  current.copies--;
  if (current.copies === 0) runningImports.delete(requestId);
}

/**
 * The import queue's handler. Two doors can both pass their "already queued" check and queue one
 * request twice; the second job to start while the first runs here imports nothing and completes.
 * The claim runs before the first await, so two jobs started together cannot both pass it.
 */
export async function runImportJob(job: BullJob<OrganizeFilesPayload>): Promise<unknown> {
  const requestId = job.data?.requestId;
  const bullJobId = String(job.id);
  const running = requestId ? claimImportRun(requestId, bullJobId, job.data.downloadPath) : null;
  if (running) {
    const jobLog = RMABLogger.forJob(job.data.jobId, 'OrganizeFiles');
    // A different folder (a manual import racing a retry) is dropped: say so where an admin will see it
    if (job.data.downloadPath !== running.downloadPath) {
      jobLog.warn(`Import for request ${requestId} is already running from ${running.downloadPath}, not starting another; this job's folder ${job.data.downloadPath} was not imported`);
    } else {
      jobLog.info(`Import for request ${requestId} is already running, not starting another`);
    }
    return { success: true, message: 'Import already running, not started again', requestId };
  }
  try {
    // A kill, a stop that left the job active, and Bull's own retry all run this same Bull job again with
    // the data saved in Redis, so the mark tells this import's rerun from a second import (#679). Not for a
    // stall replay while the first copy still runs here: that copy may yet deliver the request.
    const claimedBefore = job.data?.importClaimed === true && !!requestId && runningImports.get(requestId)?.copies === 1;
    const { processOrganizeFiles } = await import('../processors/organize-files.processor');
    return await processOrganizeFiles(job.data, {
      claimedBefore,
      markClaimed: () => job.update({ ...job.data, importClaimed: true }),
      markDelivered: () => job.update({ ...job.data, importClaimed: false }),
    });
  } finally {
    if (requestId) releaseImportRun(requestId, bullJobId);
  }
}

/** The import processor (ORGANIZE_CONCURRENCY at a time) and the main queue's forwarder (1) */
export function startOrganizeProcessors(main: Queue.Queue, organize: Queue.Queue): void {
  organize.process('organize_files', ORGANIZE_CONCURRENCY, runImportJob);

  main.process('organize_files', 1, (job: BullJob<OrganizeFilesPayload>) => forwardLegacyOrganizeJob(job, organize));
}

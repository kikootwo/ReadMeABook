/**
 * Component: Job Queue Service
 * Documentation: documentation/backend/services/jobs.md
 */

import Queue, { Job as BullJob, JobOptions } from 'bull';
import Redis from 'ioredis';
import { prisma } from '../db';
import { TorrentResult } from '../utils/ranking-algorithm';
import { DownloadClientType } from '../interfaces/download-client.interface';
import { RMABLogger } from '../utils/logger';
import { processSingleton } from '../utils/process-singleton';
import { isProcessStopping } from '../utils/process-stopping';
import { markRequestFailedUnlessStopped } from '../utils/request-stop-guard';
import { markSeriesDownloadFailed } from './series-download-lifecycle';
import { markJobQueued } from '../utils/job-queued-error';
import { createQueueShutdownTarget, JOB_QUEUE_SINGLETON_KEY, JobActivityTracker, QueueShutdownTarget } from './job-activity-tracker';
import { handleStallLimitFailure } from './job-stall-failure';
import { jobRowWhere, JobRowRef, OrderedJobRowWrites } from './job-row-writes';
import { addImportJob, createOrganizeQueue, DEFAULT_IMPORT_PRIORITY, findQueuedImport, isOrganizeBullJobId, JOB_DEFAULT_OPTIONS, MAIN_QUEUE_NAME, OrganizeFilesPayload, startOrganizeProcessors } from './organize-queue';
import type { NotificationEvent } from '@/lib/constants/notification-events';

const logger = RMABLogger.create('JobQueue');

export type JobType =
  | 'search_indexers'
  | 'download_torrent'
  | 'monitor_download'
  | 'organize_files'
  | 'scan_plex'
  | 'plex_library_scan'
  | 'plex_recently_added_check'
  | 'audible_refresh'
  | 'retry_missing_torrents'
  | 'retry_failed_imports'
  | 'find_missing_ebooks'
  | 'cleanup_seeded_torrents'
  | 'monitor_rss_feeds'
  | 'sync_reading_shelves'
  | 'check_watched_lists'
  | 'backfill_requester_tags'
  | 'send_notification'
  // Ebook-specific job types
  | 'search_ebook'
  | 'start_direct_download'
  | 'monitor_direct_download'
  // Series pack job types
  | 'download_series_pack'
  | 'monitor_series_pack'
  | 'split_series_pack';

export interface JobPayload {
  jobId?: string; // Database job ID (added automatically by addJob)
  [key: string]: any;
}

export interface SearchIndexersPayload extends JobPayload {
  requestId: string;
  audiobook: {
    id: string;
    title: string;
    author: string;
    asin?: string; // Optional ASIN for runtime-based size scoring
  };
  clientFailures?: number; // Release failures so far in an automatic chain (#332)
}

/** Carried search → download → monitor by automatic grabs; absent on a download/monitor job = hand-picked (#332) */
export interface ClientFailureChain {
  clientFailures?: number;
}

export interface DownloadTorrentPayload extends JobPayload {
  requestId: string;
  audiobook: {
    id: string;
    title: string;
    author: string;
  };
  torrent: TorrentResult;
  /** Ranked candidates after `torrent`, used when an upstream grab is rate-limited/unavailable. */
  alternateTorrents?: TorrentResult[];
  clientFailures?: number; // Set only by automatic search (#332)
  /**
   * An admin-uploaded .torrent (base64), added in place of `torrent.downloadUrl` (Add Torrent).
   * Lives in the queue's job data only: the `jobs` row holds a StoredTorrentFile in its place.
   */
  torrentFile?: string;
}

/** What the `jobs` row keeps of an uploaded .torrent: never the bytes */
export interface StoredTorrentFile {
  omitted: true;
  bytes: number;
  infoHash: string;
}

/** An uploaded .torrent for addDownloadJob: the bytes, plus what its `jobs` row may keep */
export interface UploadedTorrentFile {
  data: Buffer;
  infoHash: string;
}

export interface MonitorDownloadPayload extends JobPayload {
  requestId: string;
  downloadHistoryId: string;
  downloadClientId: string;
  downloadClient: DownloadClientType;
  lastProgress?: number;  // Previous poll's progress (0-100) for stall detection
  stallCount?: number;    // Consecutive polls with no progress change (drives backoff)
  pathWaitCount?: number; // Consecutive polls waiting for content_path to relocate to save_path
  connectionFailureCount?: number; // Consecutive polls where the download client was unreachable
  clientFailures?: number; // Set only for automatic grabs (#332)
}

export interface DownloadSeriesPackPayload extends JobPayload {
  seriesDownloadId: string;
  torrent: TorrentResult;
}

export interface MonitorSeriesPackPayload extends JobPayload {
  seriesDownloadId: string;
  downloadClientId: string;
  downloadClient: DownloadClientType;
  lastProgress?: number;
  stallCount?: number;
  pathWaitCount?: number;
  connectionFailureCount?: number;
}

export interface SplitSeriesPackPayload extends JobPayload {
  seriesDownloadId: string;
  downloadPath: string;
}

export type { OrganizeFilesPayload } from './organize-queue';

export interface ScanPlexPayload extends JobPayload {
  libraryId?: string;
  partial?: boolean;
  path?: string;
}

export interface PlexRecentlyAddedPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface MonitorRssFeedsPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface AudibleRefreshPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface RetryMissingTorrentsPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface RetryFailedImportsPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface FindMissingEbooksPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface CleanupSeededTorrentsPayload extends JobPayload {
  scheduledJobId?: string;
}

export interface SyncShelvesPayload extends JobPayload {
  scheduledJobId?: string;
  shelfId?: string;
  shelfType?: 'goodreads' | 'hardcover';
  userId?: string;
  maxLookupsPerShelf?: number;
}

export interface CheckWatchedListsPayload extends JobPayload {
  scheduledJobId?: string;
  /** If set, only process watched items for this user */
  userId?: string;
  /** If set, only process this specific series */
  seriesAsin?: string;
  /** If set, only process this specific author */
  authorAsin?: string;
}

// Ebook-specific payload interfaces
export interface SearchEbookPayload extends JobPayload {
  requestId: string;
  audiobook: {
    id: string;
    title: string;
    author: string;
    asin?: string; // ASIN for Anna's Archive search (best match)
  };
  preferredFormat?: string; // epub, pdf, mobi, azw3 (default: from config)
}

export interface EbookSearchResult {
  md5: string;
  title: string;
  author: string;
  format: string;
  fileSize?: number;
  downloadUrls: string[]; // Slow download URLs from Anna's Archive
  source: 'annas_archive'; // For future indexer support
  score: number; // Ranking score (for future multi-source ranking)
}

export interface StartDirectDownloadPayload extends JobPayload {
  requestId: string;
  downloadHistoryId: string;
  downloadUrl: string;
  targetFilename: string;
  expectedSize?: number;
}

export interface MonitorDirectDownloadPayload extends JobPayload {
  requestId: string;
  downloadHistoryId: string;
  downloadId: string; // Internal tracking ID
  targetPath: string; // Full path to the downloading file
  expectedSize?: number;
}

export interface SendNotificationPayload extends JobPayload {
  event: NotificationEvent;
  requestId?: string;
  issueId?: string;
  title: string;
  author: string;
  userName: string;
  message?: string;
  requestType?: string; // 'audiobook' | 'ebook' — drives type-specific notification titles
  timestamp: Date;
}

export interface QueueStats {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}

export class JobQueueService {
  private queue: Queue.Queue;
  /** audiobook-organize: imports only, ORGANIZE_CONCURRENCY at a time (#629) */
  private organizeQueue: Queue.Queue;
  private redis: Redis;
  /** Schedule ids already warned about a missing scheduled_jobs row (one warning per id) */
  private missingScheduleWarned = new Set<string>();
  /** Jobs running in this process and pending jobs-table writes (read at shutdown) */
  private readonly activity = new JobActivityTracker();
  /** Lifecycle writes per Bull job, applied in event order (#669) */
  private readonly rowWrites = new OrderedJobRowWrites();

  constructor() {
    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

    // Create Redis client
    this.redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      retryStrategy: (times) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
    });

    // Increase max listeners to accommodate all job processors (12 total)
    this.redis.setMaxListeners(20);

    // Create Bull queues: every job type but imports, and imports
    this.queue = new Queue(MAIN_QUEUE_NAME, redisUrl, { defaultJobOptions: JOB_DEFAULT_OPTIONS });

    // Increase max listeners to accommodate all job processors (12 total)
    this.queue.setMaxListeners(20);
    this.organizeQueue = createOrganizeQueue(redisUrl);

    for (const queue of [this.queue, this.organizeQueue]) this.setupEventHandlers(queue);
    // A queue created while the app is stopping must not start a job it would cut
    if (isProcessStopping()) logger.warn('App is stopping; job processors not started');
    else this.startProcessors();
  }

  /**
   * Setup event handlers for job lifecycle
   */
  private setupEventHandlers(queue: Queue.Queue): void {
    queue.on('completed', async (job: BullJob, result: any) => {
      logger.info(`Job ${job.id} completed`, { result });
      await this.activity.trackWrite(this.updateJobInDatabase(job, 'completed', result));
    });

    queue.on('failed', async (job: BullJob | null, error: Error) => {
      if (!job) return; // stall-limit failure for a job already removed from Redis
      logger.error(`Job ${job.id} failed`, { error: error.message });
      await this.activity.trackWrite(this.updateJobInDatabase(job, 'failed', null, error.message, error.stack));
      await this.activity.trackWrite(handleStallLimitFailure(job, error, this.activity));

      // Handle permanent failures for specific job types after all retries exhausted
      if (job.name === 'monitor_download' && job.data) {
        const payload = job.data as MonitorDownloadPayload;
        logger.error(`MonitorDownload job permanently failed for request ${payload.requestId} after ${job.attemptsMade} attempts`);

        // Update request status to failed (only happens after all retries exhausted).
        // A cancelled or deleted request is left as it is.
        try {
          const marked = await markRequestFailedUnlessStopped(
            payload.requestId,
            error.message || 'Failed to monitor download after multiple retries'
          );

          if (!marked) {
            logger.info(`Request ${payload.requestId} is cancelled or deleted, leaving it unchanged after monitor failure`);
          } else if (payload.downloadHistoryId) {
            // Update download history
            await prisma.downloadHistory.update({
              where: { id: payload.downloadHistoryId },
              data: {
                downloadStatus: 'failed',
                downloadError: error.message || 'Failed to monitor download',
              },
            });
          }
        } catch (updateError) {
          logger.error('Failed to update request/download status', { error: updateError instanceof Error ? updateError.message : String(updateError) });
        }
      }

      // Safety net for download_torrent: if the processor skipped marking the
      // request as failed (e.g. connection error with Bull retries), ensure the
      // request is marked failed after all retries are exhausted.
      if (job.name === 'download_torrent' && job.data) {
        const payload = job.data as DownloadTorrentPayload;
        logger.error(`DownloadTorrent job permanently failed for request ${payload.requestId} after ${job.attemptsMade} attempts`);

        try {
          const marked = await markRequestFailedUnlessStopped(
            payload.requestId,
            error.message || 'Failed to add download after multiple retries'
          );
          if (!marked) {
            logger.info(`Request ${payload.requestId} is cancelled or deleted, leaving it unchanged after download_torrent failure`);
          }
        } catch (updateError) {
          logger.error('Failed to update request status after download_torrent failure', {
            error: updateError instanceof Error ? updateError.message : String(updateError),
          });
        }
      }

      // Safety net for series pack jobs: ensure SeriesDownload + active children are marked
      // failed after all Bull retries exhaust (prevents permanent 409 deadlocks).
      if (
        (job.name === 'download_series_pack' || job.name === 'monitor_series_pack' || job.name === 'split_series_pack')
        && job.data
      ) {
        const seriesDownloadId = (job.data as { seriesDownloadId?: string }).seriesDownloadId;
        if (seriesDownloadId) {
          logger.error(`${job.name} permanently failed for SeriesDownload ${seriesDownloadId} after ${job.attemptsMade} attempts`);
          try {
            await markSeriesDownloadFailed(
              seriesDownloadId,
              error.message || `${job.name} failed after multiple retries`
            );
          } catch (updateError) {
            logger.error(`Failed to update SeriesDownload status after ${job.name} failure`, {
              error: updateError instanceof Error ? updateError.message : String(updateError),
            });
          }
        }
      }
    });

    queue.on('stalled', async (job: BullJob) => {
      logger.warn(`Job ${job.id} stalled`);
      await this.activity.trackWrite(this.updateJobInDatabase(job, 'stuck'));
    });

    // Local event: `running` is the handler's promise
    queue.on('active', async (job: BullJob, running?: Promise<unknown>) => {
      this.activity.trackActive(job, running);
      await this.activity.trackWrite(this.updateJobInDatabase(job, 'active'));
    });

    queue.on('error', (error: Error) => {
      logger.error(`Queue error on ${queue.name}`, { error: error.message });
    });
  }

  /**
   * Start job processors for each job type
   */
  private startProcessors(): void {
    // Search indexers processor
    this.queue.process('search_indexers', 2, async (job: BullJob<SearchIndexersPayload>) => {
      const { processSearchIndexers } = await import('../processors/search-indexers.processor');
      return await processSearchIndexers(job.data, { attemptsMade: job.attemptsMade, attempts: job.opts?.attempts });
    });

    // Download torrent processor
    this.queue.process('download_torrent', 2, async (job: BullJob<DownloadTorrentPayload>) => {
      const { processDownloadTorrent } = await import('../processors/download-torrent.processor');
      return await processDownloadTorrent(job.data, { attemptsMade: job.attemptsMade, attempts: job.opts?.attempts });
    });

    // Monitor download processor
    this.queue.process('monitor_download', 2, async (job: BullJob<MonitorDownloadPayload>) => {
      const { processMonitorDownload } = await import('../processors/monitor-download.processor');
      return await processMonitorDownload(job.data);
    });

    // Imports on their own queue; organize_files left on this one is forwarded there
    startOrganizeProcessors(this.queue, this.organizeQueue);

    // Scan Plex processor
    this.queue.process('scan_plex', 1, async (job: BullJob<ScanPlexPayload>) => {
      const { processScanPlex } = await import('../processors/scan-plex.processor');
      return await processScanPlex(job.data);
    });

    // Scheduled job processors
    this.queue.process('plex_library_scan', 1, async (job: BullJob) => {
      // plex_library_scan is just an alias for scan_plex
      const { processScanPlex } = await import('../processors/scan-plex.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'plex_library_scan');
      return await processScanPlex(payloadWithJobId);
    });

    this.queue.process('plex_recently_added_check', 1, async (job: BullJob<PlexRecentlyAddedPayload>) => {
      const { processPlexRecentlyAddedCheck } = await import('../processors/plex-recently-added.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'plex_recently_added_check');
      return await processPlexRecentlyAddedCheck(payloadWithJobId);
    });

    this.queue.process('monitor_rss_feeds', 1, async (job: BullJob<MonitorRssFeedsPayload>) => {
      const { processMonitorRssFeeds } = await import('../processors/monitor-rss-feeds.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'monitor_rss_feeds');
      return await processMonitorRssFeeds(payloadWithJobId);
    });

    this.queue.process('audible_refresh', 1, async (job: BullJob<AudibleRefreshPayload>) => {
      const { processAudibleRefresh } = await import('../processors/audible-refresh.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'audible_refresh');
      return await processAudibleRefresh(payloadWithJobId);
    });

    this.queue.process('retry_missing_torrents', 1, async (job: BullJob<RetryMissingTorrentsPayload>) => {
      const { processRetryMissingTorrents } = await import('../processors/retry-missing-torrents.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'retry_missing_torrents');
      return await processRetryMissingTorrents(payloadWithJobId);
    });

    this.queue.process('retry_failed_imports', 1, async (job: BullJob<RetryFailedImportsPayload>) => {
      const { processRetryFailedImports } = await import('../processors/retry-failed-imports.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'retry_failed_imports');
      return await processRetryFailedImports(payloadWithJobId);
    });

    this.queue.process('find_missing_ebooks', 1, async (job: BullJob<FindMissingEbooksPayload>) => {
      const { processFindMissingEbooks } = await import('../processors/find-missing-ebooks.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'find_missing_ebooks');
      return await processFindMissingEbooks(payloadWithJobId);
    });

    this.queue.process('cleanup_seeded_torrents', 1, async (job: BullJob<CleanupSeededTorrentsPayload>) => {
      const { processCleanupSeededTorrents } = await import('../processors/cleanup-seeded-torrents.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'cleanup_seeded_torrents');
      return await processCleanupSeededTorrents(payloadWithJobId);
    });

    this.queue.process('sync_reading_shelves', 1, async (job: BullJob<SyncShelvesPayload>) => {
      const { processSyncShelves } = await import('../processors/sync-shelves.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'sync_reading_shelves');
      return await processSyncShelves(payloadWithJobId);
    });

    this.queue.process('backfill_requester_tags', 1, async (job: BullJob<JobPayload>) => {
      const { processBackfillRequesterTags } = await import('../processors/backfill-requester-tags.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'backfill_requester_tags');
      return await processBackfillRequesterTags(payloadWithJobId);
    });

    this.queue.process('check_watched_lists', 1, async (job: BullJob<CheckWatchedListsPayload>) => {
      const { processCheckWatchedLists } = await import('../processors/check-watched-lists.processor');
      const payloadWithJobId = await this.ensureJobRecord(job, 'check_watched_lists');
      return await processCheckWatchedLists(payloadWithJobId);
    });

    // Send notification processor
    this.queue.process('send_notification', 2, async (job: BullJob<SendNotificationPayload>) => {
      const { processSendNotification } = await import('../processors/send-notification.processor');
      return await processSendNotification(job.data);
    });

    // Ebook-specific processors
    this.queue.process('search_ebook', 2, async (job: BullJob<SearchEbookPayload>) => {
      const { processSearchEbook } = await import('../processors/search-ebook.processor');
      return await processSearchEbook(job.data);
    });

    this.queue.process('start_direct_download', 2, async (job: BullJob<StartDirectDownloadPayload>) => {
      const { processStartDirectDownload } = await import('../processors/direct-download.processor');
      return await processStartDirectDownload(job.data);
    });

    this.queue.process('monitor_direct_download', 2, async (job: BullJob<MonitorDirectDownloadPayload>) => {
      const { processMonitorDirectDownload } = await import('../processors/direct-download.processor');
      return await processMonitorDirectDownload(job.data);
    });

    this.queue.process('download_series_pack', 2, async (job: BullJob<DownloadSeriesPackPayload>) => {
      const { processDownloadSeriesPack } = await import('../processors/download-series-pack.processor');
      return await processDownloadSeriesPack(job.data);
    });

    this.queue.process('monitor_series_pack', 2, async (job: BullJob<MonitorSeriesPackPayload>) => {
      const { processMonitorSeriesPack } = await import('../processors/monitor-series-pack.processor');
      return await processMonitorSeriesPack(job.data);
    });

    this.queue.process('split_series_pack', 1, async (job: BullJob<SplitSeriesPackPayload>) => {
      const { processSplitSeriesPack } = await import('../processors/split-series-pack.processor');
      return await processSplitSeriesPack(job.data);
    });
  }

  /**
   * Ensure a database Job record exists for scheduled jobs
   * If jobId is already in payload (manual trigger), return as-is
   * Otherwise, create a Job record for timer-triggered scheduled jobs
   * Also updates the lastRun timestamp for timer-triggered scheduled jobs
   */
  private async ensureJobRecord(job: BullJob, jobType: JobType): Promise<any> {
    const payload = job.data;

    // If jobId already exists (manual trigger via addJob), return payload as-is
    if (payload.jobId) {
      return payload;
    }

    // Check if a Job record already exists for this Bull job
    const existingJob = await prisma.job.findFirst({
      where: { bullJobId: job.id as string },
    });

    if (existingJob) {
      // Update lastRun for the scheduled job if this is a timer-triggered job
      if (payload.scheduledJobId) {
        await this.recordScheduledRun(payload.scheduledJobId);
      }
      return { ...payload, jobId: existingJob.id };
    }

    // Create a new Job record for this scheduled job
    const dbJob = await prisma.job.create({
      data: {
        bullJobId: job.id as string,
        requestId: payload.requestId || null,
        type: jobType,
        status: 'pending',
        priority: 0,
        payload,
        maxAttempts: 3,
      },
    });

    // Update lastRun for the scheduled job if this is a timer-triggered job
    if (payload.scheduledJobId) {
      await this.recordScheduledRun(payload.scheduledJobId);
    }

    return { ...payload, jobId: dbJob.id };
  }

  /**
   * Set lastRun on a timer-triggered job's schedule row. A row that no longer exists
   * (repeatable job left in Redis after its row was deleted, #222) warns once per id;
   * the scheduler removes such repeatable jobs at its next start.
   */
  private async recordScheduledRun(scheduledJobId: string): Promise<void> {
    try {
      await prisma.scheduledJob.update({
        where: { id: scheduledJobId },
        data: { lastRun: new Date() },
      });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2025') {
        if (!this.missingScheduleWarned.has(scheduledJobId)) {
          this.missingScheduleWarned.add(scheduledJobId);
          logger.warn(`Scheduled job ${scheduledJobId} no longer exists; its repeatable job will be removed at the next restart`);
        }
        return;
      }
      logger.error(`Failed to update lastRun for scheduled job ${scheduledJobId}`, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Write a lifecycle status to the job's rows (jobRowWhere), after this job's earlier writes */
  private updateJobInDatabase(job: JobRowRef, status: string, result?: unknown, errorMessage?: string, stackTrace?: string): Promise<void> {
    return this.rowWrites.run(String(job.id), () => this.writeJobRow(job, status, result, errorMessage, stackTrace));
  }

  private async writeJobRow(
    job: JobRowRef,
    status: string,
    result?: any,
    errorMessage?: string,
    stackTrace?: string
  ): Promise<void> {
    try {
      const updateData: any = {
        status,
        updatedAt: new Date(),
      };

      if (status === 'active') {
        updateData.startedAt = new Date();
      }

      if (status === 'completed' || status === 'failed') {
        updateData.completedAt = new Date();
      }

      if (result) {
        updateData.result = result;
      }

      if (errorMessage) {
        updateData.errorMessage = errorMessage;
      }

      if (stackTrace) {
        updateData.stackTrace = stackTrace;
      }

      await prisma.job.updateMany({
        where: jobRowWhere(job, status),
        data: updateData,
      });
    } catch (error) {
      logger.error('Failed to update job in database', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Add a job to the queue. `dbPayload`: what the `jobs` row keeps when it must differ from the
   * queue's job data (an uploaded .torrent stays out of the database).
   */
  private async addJob(
    type: JobType,
    payload: JobPayload,
    options?: JobOptions,
    dbPayload: JobPayload = payload
  ): Promise<string> {
    // First create the database job record
    const dbJob = await prisma.job.create({
      data: {
        bullJobId: null, // Will be updated after Bull job is created
        requestId: payload.requestId || null,
        type,
        status: 'pending',
        priority: options?.priority || 0,
        payload: dbPayload,
        maxAttempts: options?.attempts || 3,
      },
    });

    // Add jobId to payload so processors can access it
    const payloadWithJobId = { ...payload, jobId: dbJob.id };

    // Create Bull job
    const bullJob = await this.queue.add(type, payloadWithJobId, options);

    // Update database job with Bull job ID (the job is queued now: a failure here is marked so)
    try {
      await prisma.job.update({
        where: { id: dbJob.id },
        data: { bullJobId: bullJob.id as string },
      });
    } catch (error) {
      markJobQueued(error);
      throw error;
    }

    return dbJob.id;
  }

  /**
   * Add search indexers job
   */
  async addSearchJob(
    requestId: string,
    audiobook: { id: string; title: string; author: string; asin?: string },
    chain?: ClientFailureChain & { jobId?: string; delay?: number } // jobId: fixed Bull id, a duplicate add is ignored (#332); delay: ms before it may start (#601)
  ): Promise<string> {
    return await this.addJob(
      'search_indexers',
      {
        requestId,
        audiobook,
        ...(chain?.clientFailures !== undefined && { clientFailures: chain.clientFailures }),
      } as SearchIndexersPayload,
      {
        priority: 10, // High priority for user-initiated requests
        ...(chain?.jobId && { jobId: chain.jobId }),
        ...(chain?.delay && { delay: chain.delay }),
      }
    );
  }

  /**
   * Add download torrent job
   */
  async addDownloadJob(
    requestId: string,
    audiobook: { id: string; title: string; author: string },
    torrent: TorrentResult,
    alternateTorrents: TorrentResult[] = [],
    chain?: ClientFailureChain,
    torrentFile?: UploadedTorrentFile // admin Add Torrent: queue data only, never the jobs row
  ): Promise<string> {
    const payload = {
      requestId,
      audiobook,
      torrent,
      alternateTorrents,
      ...(chain?.clientFailures !== undefined && { clientFailures: chain.clientFailures }),
    } as DownloadTorrentPayload;
    if (!torrentFile) {
      return await this.addJob('download_torrent', payload, { priority: 9 }); // High priority - download selected torrent
    }
    const stored: StoredTorrentFile = { omitted: true, bytes: torrentFile.data.length, infoHash: torrentFile.infoHash };
    // Bull drops the job (and the bytes with it) once it completes or fails for good; retries before that keep it
    return await this.addJob(
      'download_torrent',
      { ...payload, torrentFile: torrentFile.data.toString('base64') },
      { priority: 9, removeOnComplete: true, removeOnFail: true },
      { ...payload, torrentFile: stored }
    );
  }

  /**
   * Add monitor download job
   */
  async addMonitorJob(
    requestId: string,
    downloadHistoryId: string,
    downloadClientId: string,
    downloadClient: DownloadClientType,
    delaySeconds: number = 0,
    lastProgress?: number,
    stallCount?: number,
    pathWaitCount?: number,
    connectionFailureCount?: number,
    chain?: ClientFailureChain
  ): Promise<string> {
    return await this.addJob(
      'monitor_download',
      {
        requestId,
        downloadHistoryId,
        downloadClientId,
        downloadClient,
        lastProgress,
        stallCount,
        pathWaitCount,
        connectionFailureCount,
        ...(chain?.clientFailures !== undefined && { clientFailures: chain.clientFailures }),
      } as MonitorDownloadPayload,
      {
        priority: 5, // Medium priority
        delay: delaySeconds * 1000, // Convert seconds to milliseconds
      }
    );
  }

  /**
   * Add organize files job
   * Note: targetPath parameter is deprecated and unused (reads from database config instead)
   */
  async addOrganizeJob(
    requestId: string,
    audiobookId: string,
    downloadPath: string,
    targetPath?: string,
    cleanupSource?: boolean,
    selectedFiles?: string[],
    downloadHistoryId?: string,
    opts?: { priority?: number }
  ): Promise<string> {
    return await addImportJob(
      this.organizeQueue,
      {
        requestId,
        audiobookId,
        downloadPath,
        targetPath, // Not used by processor
        cleanupSource,
        selectedFiles,
        downloadHistoryId,
      } as OrganizeFilesPayload,
      { priority: opts?.priority ?? DEFAULT_IMPORT_PRIORITY }
    );
  }

  /**
   * Add download series pack job
   */
  async addDownloadSeriesPackJob(
    seriesDownloadId: string,
    torrent: TorrentResult
  ): Promise<string> {
    return await this.addJob(
      'download_series_pack',
      {
        seriesDownloadId,
        torrent,
      } as DownloadSeriesPackPayload,
      {
        priority: 9,
      }
    );
  }

  /**
   * Add monitor series pack job
   */
  async addMonitorSeriesPackJob(
    seriesDownloadId: string,
    downloadClientId: string,
    downloadClient: DownloadClientType,
    delaySeconds: number = 10,
    lastProgress?: number,
    stallCount?: number,
    pathWaitCount?: number,
    connectionFailureCount?: number
  ): Promise<string> {
    return await this.addJob(
      'monitor_series_pack',
      {
        seriesDownloadId,
        downloadClientId,
        downloadClient,
        lastProgress,
        stallCount,
        pathWaitCount,
        connectionFailureCount,
      } as MonitorSeriesPackPayload,
      {
        priority: 5,
        delay: delaySeconds * 1000,
      }
    );
  }

  /**
   * Add split series pack job
   */
  async addSplitSeriesPackJob(
    seriesDownloadId: string,
    downloadPath: string
  ): Promise<string> {
    return await this.addJob(
      'split_series_pack',
      {
        seriesDownloadId,
        downloadPath,
      } as SplitSeriesPackPayload,
      {
        priority: 8,
      }
    );
  }

  /**
   * Add Plex scan job
   */
  async addPlexScanJob(libraryId: string, partial?: boolean, path?: string): Promise<string> {
    return await this.addJob(
      'scan_plex',
      {
        libraryId,
        partial,
        path,
      } as ScanPlexPayload,
      {
        priority: 7,
      }
    );
  }

  /**
   * Add Plex recently added check job
   */
  async addPlexRecentlyAddedJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'plex_recently_added_check',
      {
        scheduledJobId,
      } as PlexRecentlyAddedPayload,
      {
        priority: 8,
      }
    );
  }

  /**
   * Add RSS feed monitoring job
   */
  async addMonitorRssFeedsJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'monitor_rss_feeds',
      {
        scheduledJobId,
      } as MonitorRssFeedsPayload,
      {
        priority: 8,
      }
    );
  }

  /**
   * Add Audible refresh job
   */
  async addAudibleRefreshJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'audible_refresh',
      {
        scheduledJobId,
      } as AudibleRefreshPayload,
      {
        priority: 9,
      }
    );
  }

  /**
   * Add retry missing torrents job
   */
  async addRetryMissingTorrentsJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'retry_missing_torrents',
      {
        scheduledJobId,
      } as RetryMissingTorrentsPayload,
      {
        priority: 7,
      }
    );
  }

  /**
   * Add retry failed imports job
   */
  async addRetryFailedImportsJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'retry_failed_imports',
      {
        scheduledJobId,
      } as RetryFailedImportsPayload,
      {
        priority: 7,
      }
    );
  }

  /**
   * Add find missing ebooks job
   */
  async addFindMissingEbooksJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'find_missing_ebooks',
      {
        scheduledJobId,
      } as FindMissingEbooksPayload,
      {
        priority: 7,
      }
    );
  }

  /**
   * Add cleanup seeded torrents job
   */
  async addCleanupSeededTorrentsJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'cleanup_seeded_torrents',
      {
        scheduledJobId,
      } as CleanupSeededTorrentsPayload,
      {
        priority: 10,
      }
    );
  }

  /**
   * Add sync reading shelves job
   */
  async addSyncShelvesJob(
    scheduledJobId?: string,
    shelfId?: string,
    shelfType?: 'goodreads' | 'hardcover',
    maxLookupsPerShelf?: number,
    userId?: string
  ): Promise<string> {
    return await this.addJob(
      'sync_reading_shelves',
      {
        scheduledJobId,
        shelfId,
        shelfType,
        maxLookupsPerShelf,
        userId,
      } as SyncShelvesPayload,
      {
        priority: 7,
      }
    );
  }

  /**
   * Add the requester tag backfill (#232), at most one waiting or active; attempts 1 (no retry).
   * Returns null when one is already queued.
   */
  async addBackfillRequesterTagsJob(): Promise<string | null> {
    const pending = await this.queue.getJobs(['waiting', 'active', 'delayed']);
    if (pending.some((job) => job?.name === 'backfill_requester_tags')) {
      logger.info('Requester tag backfill already queued or running; not queuing another');
      return null;
    }
    return await this.addJob('backfill_requester_tags', {}, { priority: 7, attempts: 1 });
  }

  /**
   * Add check watched lists job (watched series + watched authors)
   */
  async addCheckWatchedListsJob(scheduledJobId?: string): Promise<string> {
    return await this.addJob(
      'check_watched_lists',
      {
        scheduledJobId,
      } as CheckWatchedListsPayload,
      {
        priority: 7,
      }
    );
  }

  /**
   * Add a targeted check for a specific watched series or author for a specific user.
   * Used for immediate processing when a user adds a new watch.
   */
  async addCheckWatchedItemJob(userId: string, seriesAsin?: string, authorAsin?: string): Promise<string> {
    return await this.addJob(
      'check_watched_lists',
      {
        userId,
        seriesAsin,
        authorAsin,
      } as CheckWatchedListsPayload,
      {
        priority: 8, // Higher than scheduled (7) since user-initiated
      }
    );
  }

  // =========================================================================
  // EBOOK-SPECIFIC JOB METHODS
  // =========================================================================

  /**
   * Add search ebook job (Anna's Archive search)
   */
  async addSearchEbookJob(
    requestId: string,
    audiobook: { id: string; title: string; author: string; asin?: string },
    preferredFormat?: string,
    options?: { delay?: number } // delay: ms before it may start (#601)
  ): Promise<string> {
    return await this.addJob(
      'search_ebook',
      {
        requestId,
        audiobook,
        preferredFormat,
      } as SearchEbookPayload,
      {
        priority: 10, // High priority for user-initiated requests
        ...(options?.delay && { delay: options.delay }),
      }
    );
  }

  /**
   * Add start direct download job (HTTP download for ebooks)
   */
  async addStartDirectDownloadJob(
    requestId: string,
    downloadHistoryId: string,
    downloadUrl: string,
    targetFilename: string,
    expectedSize?: number
  ): Promise<string> {
    return await this.addJob(
      'start_direct_download',
      {
        requestId,
        downloadHistoryId,
        downloadUrl,
        targetFilename,
        expectedSize,
      } as StartDirectDownloadPayload,
      {
        priority: 9, // High priority - download selected ebook
      }
    );
  }

  /**
   * Add monitor direct download job (tracks HTTP download progress)
   */
  async addMonitorDirectDownloadJob(
    requestId: string,
    downloadHistoryId: string,
    downloadId: string,
    targetPath: string,
    expectedSize?: number,
    delaySeconds: number = 0
  ): Promise<string> {
    return await this.addJob(
      'monitor_direct_download',
      {
        requestId,
        downloadHistoryId,
        downloadId,
        targetPath,
        expectedSize,
      } as MonitorDirectDownloadPayload,
      {
        priority: 5, // Medium priority
        delay: delaySeconds * 1000,
      }
    );
  }

  /**
   * Get job by ID
   */
  async getJob(jobId: string): Promise<any | null> {
    return await prisma.job.findUnique({
      where: { id: jobId },
    });
  }

  /**
   * Get all jobs for a request
   */
  async getJobsByRequest(requestId: string): Promise<any[]> {
    return await prisma.job.findMany({
      where: { requestId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * True while Bull keeps a job with this Bull id, in any state (until removeOnComplete/removeOnFail
   * prunes it). Reads Bull itself, so it sees a job whose `jobs` row never got its bullJobId.
   */
  async hasBullJob(bullJobId: string): Promise<boolean> {
    return (await this.queueFor(bullJobId).getJob(bullJobId)) !== null;
  }

  /** True while an import of this request is queued or running; throws when that cannot be read (#629) */
  async hasQueuedImport(requestId: string): Promise<boolean> {
    return (await findQueuedImport(requestId, this.queue, this.organizeQueue)) !== null;
  }

  /** The queue that holds a job with this Bull id */
  private queueFor(bullJobId: string): Queue.Queue {
    return isOrganizeBullJobId(bullJobId) ? this.organizeQueue : this.queue;
  }

  /**
   * Get queue statistics
   */
  async getQueueStats(): Promise<QueueStats> {
    const counts = await this.queue.getJobCounts();
    return {
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  }

  /**
   * Get active jobs
   */
  async getActiveJobs(): Promise<any[]> {
    const bullJobs = await this.queue.getActive();
    const jobIds = bullJobs.map((j) => j.id as string);

    return await prisma.job.findMany({
      where: {
        bullJobId: { in: jobIds },
      },
    });
  }

  /**
   * Get failed jobs
   */
  async getFailedJobs(limit: number = 50): Promise<any[]> {
    return await prisma.job.findMany({
      where: { status: 'failed' },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }

  /**
   * Retry a failed job
   */
  async retryJob(jobId: string): Promise<void> {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      throw new Error('Job not found');
    }

    if (job.bullJobId) {
      const bullJob = await this.queueFor(job.bullJobId).getJob(job.bullJobId);
      if (bullJob) {
        await bullJob.retry();
      }
    }

    await prisma.job.update({
      where: { id: jobId },
      data: {
        status: 'pending',
        attempts: 0,
        errorMessage: null,
        stackTrace: null,
      },
    });
  }

  /**
   * Cancel a job
   */
  async cancelJob(jobId: string): Promise<void> {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      throw new Error('Job not found');
    }

    if (job.bullJobId) {
      const bullJob = await this.queueFor(job.bullJobId).getJob(job.bullJobId);
      if (bullJob) {
        await bullJob.remove();
      }
    }

    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'cancelled' },
    });
  }

  /** Pause both queues */
  async pauseQueue(): Promise<void> {
    await Promise.all([this.queue.pause(), this.organizeQueue.pause()]);
  }

  /** Resume both queues */
  async resumeQueue(): Promise<void> {
    await Promise.all([this.queue.resume(), this.organizeQueue.resume()]);
  }

  /** Close both queue connections, then the service's own */
  async close(): Promise<void> {
    await Promise.all([this.queue.close(), this.organizeQueue.close()]);
    this.redis.disconnect();
  }

  /** Stop API for the shutdown coordinator (src/lib/startup/shutdown-coordinator.ts) */
  shutdownTarget(): QueueShutdownTarget {
    return createQueueShutdownTarget([this.queue, this.organizeQueue], this.redis, this.activity);
  }

  /**
   * Add notification job
   */
  async addNotificationJob(
    event: NotificationEvent,
    requestId: string,
    title: string,
    author: string,
    userName: string,
    message?: string,
    requestType?: string
  ): Promise<string> {
    logger.info(`Queueing notification: ${event}`, { requestId, title, userName });
    return await this.addJob(
      'send_notification',
      {
        event,
        // issue_reported passes an issue ID, not a request ID — omit from payload
        // so addJob doesn't try to create a FK to the requests table.
        // The ID is still available in the notification payload for display.
        requestId: event === 'issue_reported' ? undefined : requestId,
        title,
        author,
        userName,
        message,
        requestType,
        // Pass the original ID for notification display (e.g., Discord footer)
        ...(event === 'issue_reported' && { issueId: requestId }),
        timestamp: new Date(),
      } as SendNotificationPayload,
      {
        priority: 5, // Medium priority
      }
    );
  }

  /**
   * Add a repeatable job with cron schedule
   */
  async addRepeatableJob(
    jobType: string,
    payload: JobPayload,
    cronExpression: string,
    jobId: string
  ): Promise<void> {
    await this.queue.add(jobType, payload, {
      repeat: {
        cron: cronExpression,
      },
      jobId,
    });
    logger.info(`Added repeatable job: ${jobType} with cron ${cronExpression}`);
  }

  /**
   * Remove a repeatable job
   */
  async removeRepeatableJob(
    jobType: string,
    cronExpression: string,
    jobId: string
  ): Promise<void> {
    await this.queue.removeRepeatable(jobType, {
      cron: cronExpression,
      jobId,
    });
    logger.info(`Removed repeatable job: ${jobType}`);
  }

  /**
   * Get all repeatable jobs
   */
  async getRepeatableJobs(): Promise<Queue.JobInformation[]> {
    return await this.queue.getRepeatableJobs();
  }

  /**
   * Remove a repeatable job by its Bull key (from getRepeatableJobs)
   */
  async removeRepeatableJobByKey(key: string): Promise<void> {
    await this.queue.removeRepeatableByKey(key);
  }
}

// Process-wide singleton: the constructor starts every processor, so it must
// exist once per process even if this module is evaluated more than once.
// Stopped by the shutdown coordinator (src/lib/startup/shutdown-coordinator.ts).
export function getJobQueueService(): JobQueueService {
  return processSingleton(JOB_QUEUE_SINGLETON_KEY, () => new JobQueueService());
}

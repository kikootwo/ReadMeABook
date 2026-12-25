/**
 * Component: Job Queue Service Tests
 * Documentation: documentation/backend/services/jobs.md
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();

const processorsMock = vi.hoisted(() => ({
  processSearchIndexers: vi.fn().mockResolvedValue('ok'),
  processDownloadTorrent: vi.fn().mockResolvedValue('ok'),
  processMonitorDownload: vi.fn().mockResolvedValue('ok'),
  processOrganizeFiles: vi.fn().mockResolvedValue('ok'),
  processScanPlex: vi.fn().mockResolvedValue('ok'),
  processMatchPlex: vi.fn().mockResolvedValue('ok'),
  processPlexRecentlyAddedCheck: vi.fn().mockResolvedValue('ok'),
  processMonitorRssFeeds: vi.fn().mockResolvedValue('ok'),
  processAudibleRefresh: vi.fn().mockResolvedValue('ok'),
  processRetryMissingTorrents: vi.fn().mockResolvedValue('ok'),
  processRetryFailedImports: vi.fn().mockResolvedValue('ok'),
  processCleanupSeededTorrents: vi.fn().mockResolvedValue('ok'),
  processSyncShelves: vi.fn().mockResolvedValue('ok'),
  processCheckWatchedLists: vi.fn().mockResolvedValue('ok'),
  // Ebook processors
  processSearchEbook: vi.fn().mockResolvedValue('ok'),
  processStartDirectDownload: vi.fn().mockResolvedValue('ok'),
  processMonitorDirectDownload: vi.fn().mockResolvedValue('ok'),
  // Series pack processors
  processDownloadSeriesPack: vi.fn().mockResolvedValue('ok'),
  processMonitorSeriesPack: vi.fn().mockResolvedValue('ok'),
  processSplitSeriesPack: vi.fn().mockResolvedValue('ok'),
}));

const newQueueMock = vi.hoisted(() => () => ({
  on: vi.fn(),
  process: vi.fn(),
  add: vi.fn(),
  getJobCounts: vi.fn(),
  getActive: vi.fn(),
  getJob: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  close: vi.fn(),
  removeRepeatable: vi.fn(),
  getRepeatableJobs: vi.fn(),
  setMaxListeners: vi.fn(),
}));
/** audiobook-jobs */
const queueMock = vi.hoisted(() => newQueueMock());
/** audiobook-organize (#629) */
const organizeQueueMock = vi.hoisted(() => newQueueMock());

const redisMock = vi.hoisted(() => ({
  setMaxListeners: vi.fn(),
  disconnect: vi.fn(),
}));

const QueueConstructor = vi.hoisted(() =>
  vi.fn(function Queue(name: string) {
    return name === 'audiobook-organize' ? organizeQueueMock : queueMock;
  })
);

const RedisConstructor = vi.hoisted(() =>
  vi.fn(function Redis() {
    return redisMock;
  })
);

vi.mock('bull', () => ({
  default: QueueConstructor,
}));

vi.mock('ioredis', () => ({
  default: RedisConstructor,
}));

vi.mock('@/lib/processors/search-indexers.processor', () => ({
  processSearchIndexers: processorsMock.processSearchIndexers,
}));

vi.mock('@/lib/processors/download-torrent.processor', () => ({
  processDownloadTorrent: processorsMock.processDownloadTorrent,
}));

vi.mock('@/lib/processors/monitor-download.processor', () => ({
  processMonitorDownload: processorsMock.processMonitorDownload,
}));

vi.mock('@/lib/processors/organize-files.processor', () => ({
  processOrganizeFiles: processorsMock.processOrganizeFiles,
}));

vi.mock('@/lib/processors/scan-plex.processor', () => ({
  processScanPlex: processorsMock.processScanPlex,
}));

vi.mock('@/lib/processors/match-plex.processor', () => ({
  processMatchPlex: processorsMock.processMatchPlex,
}));

vi.mock('@/lib/processors/plex-recently-added.processor', () => ({
  processPlexRecentlyAddedCheck: processorsMock.processPlexRecentlyAddedCheck,
}));

vi.mock('@/lib/processors/monitor-rss-feeds.processor', () => ({
  processMonitorRssFeeds: processorsMock.processMonitorRssFeeds,
}));

vi.mock('@/lib/processors/audible-refresh.processor', () => ({
  processAudibleRefresh: processorsMock.processAudibleRefresh,
}));

vi.mock('@/lib/processors/retry-missing-torrents.processor', () => ({
  processRetryMissingTorrents: processorsMock.processRetryMissingTorrents,
}));

vi.mock('@/lib/processors/retry-failed-imports.processor', () => ({
  processRetryFailedImports: processorsMock.processRetryFailedImports,
}));

vi.mock('@/lib/processors/cleanup-seeded-torrents.processor', () => ({
  processCleanupSeededTorrents: processorsMock.processCleanupSeededTorrents,
}));

vi.mock('@/lib/processors/sync-shelves.processor', () => ({
  processSyncShelves: processorsMock.processSyncShelves,
}));

vi.mock('@/lib/processors/check-watched-lists.processor', () => ({
  processCheckWatchedLists: processorsMock.processCheckWatchedLists,
}));

// Ebook processors
vi.mock('@/lib/processors/search-ebook.processor', () => ({
  processSearchEbook: processorsMock.processSearchEbook,
}));

vi.mock('@/lib/processors/direct-download.processor', () => ({
  processStartDirectDownload: processorsMock.processStartDirectDownload,
  processMonitorDirectDownload: processorsMock.processMonitorDirectDownload,
}));

// Series pack processors
vi.mock('@/lib/processors/download-series-pack.processor', () => ({
  processDownloadSeriesPack: processorsMock.processDownloadSeriesPack,
}));

vi.mock('@/lib/processors/monitor-series-pack.processor', () => ({
  processMonitorSeriesPack: processorsMock.processMonitorSeriesPack,
}));

vi.mock('@/lib/processors/split-series-pack.processor', () => ({
  processSplitSeriesPack: processorsMock.processSplitSeriesPack,
}));

const markSeriesDownloadFailedMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('@/lib/services/series-download-lifecycle', () => ({
  markSeriesDownloadFailed: markSeriesDownloadFailedMock,
}));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

describe('JobQueueService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queueMock.add.mockReset();
    queueMock.getJobCounts.mockReset();
    queueMock.getJob.mockReset();
    queueMock.getActive.mockReset();
    queueMock.process.mockReset();
    queueMock.on.mockReset();
    queueMock.getRepeatableJobs.mockReset();
    for (const fn of Object.values(organizeQueueMock)) fn.mockReset();
    prismaMock.job.create.mockReset();
    prismaMock.job.update.mockReset();
    prismaMock.job.updateMany.mockReset();
    prismaMock.job.findUnique.mockReset();
    prismaMock.job.findFirst.mockReset();
    prismaMock.job.findMany.mockReset();
    prismaMock.scheduledJob.update.mockReset();
    prismaMock.request.update.mockReset();
    prismaMock.downloadHistory.update.mockReset();
  });

  it('adds search jobs with priority and stores Bull job ID', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-1' });
    queueMock.add.mockResolvedValue({ id: 'bull-1' });
    prismaMock.job.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const jobId = await service.addSearchJob('req-1', {
      id: 'ab-1',
      title: 'Title',
      author: 'Author',
      asin: 'ASIN1',
    });

    expect(jobId).toBe('job-1');
    expect(prismaMock.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          requestId: 'req-1',
          type: 'search_indexers',
          priority: 10,
        }),
      })
    );
    expect(queueMock.add).toHaveBeenCalledWith(
      'search_indexers',
      expect.objectContaining({ jobId: 'job-1', requestId: 'req-1' }),
      expect.objectContaining({ priority: 10 })
    );
    expect(prismaMock.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { bullJobId: 'bull-1' },
    });
  });

  it('a failed Bull ID write after the job is queued rethrows the same error, marked as queued; an add that failed is not marked', async () => {
    const { jobWasQueued } = await import('@/lib/utils/job-queued-error');
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const book = { id: 'ab-1', title: 'Title', author: 'Author' };

    prismaMock.job.create.mockResolvedValue({ id: 'job-q' });
    queueMock.add.mockResolvedValue({ id: 'bull-q' });
    const writeError = new Error('jobs write failed');
    prismaMock.job.update.mockRejectedValue(writeError);
    const thrown = await service.addSearchJob('req-1', book).catch((error: unknown) => error);
    expect(thrown).toBe(writeError);
    expect(jobWasQueued(thrown)).toBe(true);

    const addError = new Error('redis down');
    queueMock.add.mockRejectedValue(addError);
    const notQueued = await service.addSearchJob('req-1', book).catch((error: unknown) => error);
    expect(notQueued).toBe(addError);
    expect(jobWasQueued(notQueued)).toBe(false);
  });

  it('adds download jobs with expected priority', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-2' });
    queueMock.add.mockResolvedValue({ id: 'bull-2' });
    prismaMock.job.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.addDownloadJob(
      'req-1',
      { id: 'ab-1', title: 'Title', author: 'Author' },
      { hash: 'hash' } as any,
      [{ hash: 'fallback-hash' } as any]
    );

    expect(queueMock.add).toHaveBeenCalledWith(
      'download_torrent',
      expect.objectContaining({
        requestId: 'req-1',
        jobId: 'job-2',
        alternateTorrents: [{ hash: 'fallback-hash' }],
      }),
      expect.objectContaining({ priority: 9 })
    );
  });

  it('keeps an uploaded .torrent in the queue data only: the jobs row stores a placeholder, never the bytes', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-9' });
    queueMock.add.mockResolvedValue({ id: 'bull-9' });
    prismaMock.job.update.mockResolvedValue({});
    const bytes = Buffer.from('d4:infod6:lengthi1e4:name4:Booke' + 'x'.repeat(500) + 'e');
    const base64 = bytes.toString('base64');

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.addDownloadJob(
      'req-1', { id: 'ab-1', title: 'Title', author: 'Author' }, { title: 'Book' } as never, [], undefined,
      { data: bytes, infoHash: 'a'.repeat(40) }
    );

    const rowPayload = prismaMock.job.create.mock.calls[0][0].data.payload;
    expect(rowPayload.torrentFile).toEqual({ omitted: true, bytes: bytes.length, infoHash: 'a'.repeat(40) });
    expect(JSON.stringify(rowPayload)).not.toContain(base64);
    const [, queued, options] = queueMock.add.mock.calls[0];
    expect(queued).toMatchObject({ torrentFile: base64, jobId: 'job-9', torrent: { title: 'Book' } });
    // Gone from Redis once the add completes or fails for good (no attempts override: retries keep the bytes)
    expect(options).toEqual({ priority: 9, removeOnComplete: true, removeOnFail: true });
  });

  it('keeps the queue defaults for a download job without a file', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-10' });
    queueMock.add.mockResolvedValue({ id: 'bull-10' });
    prismaMock.job.update.mockResolvedValue({});
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    await new JobQueueService().addDownloadJob('req-1', { id: 'ab-1', title: 'Title', author: 'Author' }, { title: 'Book' } as never);
    expect(queueMock.add.mock.calls[0][2]).toEqual({ priority: 9 });
  });

  it('adds monitor jobs with delay in milliseconds', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-3' });
    queueMock.add.mockResolvedValue({ id: 'bull-3' });
    prismaMock.job.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.addMonitorJob('req-2', 'hist-1', 'client-1', 'qbittorrent', 15);

    expect(queueMock.add).toHaveBeenCalledWith(
      'monitor_download',
      expect.objectContaining({ requestId: 'req-2', jobId: 'job-3' }),
      expect.objectContaining({ priority: 5, delay: 15000 })
    );
  });

  it('puts the chain count in search, download and monitor payloads only when set, and a fixed Bull id on request (#332)', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-c' });
    queueMock.add.mockResolvedValue({ id: 'bull-c' });
    prismaMock.job.update.mockResolvedValue({});
    const book = { id: 'ab-1', title: 'Title', author: 'Author' };

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.addSearchJob('req-1', book, { clientFailures: 1, jobId: 'next-release-dh-1' });
    await service.addSearchJob('req-1', book);
    await service.addDownloadJob('req-1', book, { hash: 'h' } as never, [], { clientFailures: 0 });
    await service.addDownloadJob('req-1', book, { hash: 'h' } as never);
    await service.addMonitorJob('req-1', 'dh-1', 'c-1', 'qbittorrent', 3, undefined, undefined, undefined, undefined, { clientFailures: 2 });
    await service.addMonitorJob('req-1', 'dh-1', 'c-1', 'qbittorrent', 3);

    const calls = queueMock.add.mock.calls;
    expect(calls.map(([, payload]) => payload.clientFailures)).toEqual([1, undefined, 0, undefined, 2, undefined]);
    expect(calls.map(([, payload]) => 'clientFailures' in payload)).toEqual([true, false, true, false, true, false]);
    // Bull ignores an add whose jobId already exists: a second run of the same failure queues nothing new
    expect(calls[0][2]).toEqual(expect.objectContaining({ priority: 10, jobId: 'next-release-dh-1' }));
    expect(calls[1][2]).not.toHaveProperty('jobId');
  });

  it('maps an optional search delay to the Bull delay, and adds none by default (#601)', async () => {
    prismaMock.job.create.mockResolvedValue({ id: 'job-d' });
    queueMock.add.mockResolvedValue({ id: 'bull-d' });
    prismaMock.job.update.mockResolvedValue({});
    const book = { id: 'ab-1', title: 'Title', author: 'Author' };

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.addSearchJob('req-1', book, { delay: 120000 });
    await service.addSearchJob('req-1', book);
    await service.addSearchJob('req-1', book, { delay: 0 });
    await service.addSearchEbookJob('req-1', book, 'epub', { delay: 60000 });
    await service.addSearchEbookJob('req-1', book, 'epub');

    const options = queueMock.add.mock.calls.map(([, , opts]) => opts);
    expect(options[0]).toEqual({ priority: 10, delay: 120000 });
    expect(options[1]).toEqual({ priority: 10 });
    expect(options[2]).toEqual({ priority: 10 });
    expect(options[3]).toEqual({ priority: 10, delay: 60000 });
    expect(options[4]).toEqual({ priority: 10 });
    // The delay is a queue option, never part of the job payload
    expect(queueMock.add.mock.calls.every(([, payload]) => !('delay' in payload))).toBe(true);
  });

  it('adds organize jobs with target path payload', async () => {
    prismaMock.job.create.mockImplementation(async ({ data }: { data: { id: string } }) => ({ id: data.id }));
    organizeQueueMock.add.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const jobId = await service.addOrganizeJob('req-3', 'ab-3', '/downloads/book', '/media/book');

    expect(organizeQueueMock.add).toHaveBeenCalledWith(
      'organize_files',
      expect.objectContaining({ requestId: 'req-3', targetPath: '/media/book', jobId }),
      { priority: 8, jobId: `organize-${jobId}` }
    );
    expect(queueMock.add).not.toHaveBeenCalled();
  });

  it('adds plex and scheduled jobs with expected priorities', async () => {
    const jobIds = ['job-5', 'job-6', 'job-7', 'job-8', 'job-9', 'job-10', 'job-11', 'job-12'];
    jobIds.forEach((id) => prismaMock.job.create.mockResolvedValueOnce({ id }));
    queueMock.add.mockResolvedValue({ id: 'bull' });
    prismaMock.job.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await service.addPlexScanJob('lib-1', true, '/path');
    await service.addPlexRecentlyAddedJob('sched-1');
    await service.addMonitorRssFeedsJob('sched-2');
    await service.addAudibleRefreshJob('sched-3');
    await service.addRetryMissingTorrentsJob('sched-4');
    await service.addRetryFailedImportsJob('sched-5');
    await service.addCleanupSeededTorrentsJob('sched-6');

    expect(queueMock.add.mock.calls[0][0]).toBe('scan_plex');
    expect(queueMock.add.mock.calls[0][2].priority).toBe(7);
    expect(queueMock.add.mock.calls[0][1]).toEqual(expect.objectContaining({ libraryId: 'lib-1', partial: true, path: '/path' }));

    expect(queueMock.add.mock.calls[1][0]).toBe('plex_recently_added_check');
    expect(queueMock.add.mock.calls[1][2].priority).toBe(8);

    expect(queueMock.add.mock.calls[2][0]).toBe('monitor_rss_feeds');
    expect(queueMock.add.mock.calls[2][2].priority).toBe(8);

    expect(queueMock.add.mock.calls[3][0]).toBe('audible_refresh');
    expect(queueMock.add.mock.calls[3][2].priority).toBe(9);

    expect(queueMock.add.mock.calls[4][0]).toBe('retry_missing_torrents');
    expect(queueMock.add.mock.calls[4][2].priority).toBe(7);

    expect(queueMock.add.mock.calls[5][0]).toBe('retry_failed_imports');
    expect(queueMock.add.mock.calls[5][2].priority).toBe(7);

    expect(queueMock.add.mock.calls[6][0]).toBe('cleanup_seeded_torrents');
    expect(queueMock.add.mock.calls[6][2].priority).toBe(10);
  });

  it('returns queue stats with safe defaults', async () => {
    queueMock.getJobCounts.mockResolvedValue({ waiting: 2, active: 1 });

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const stats = await service.getQueueStats();

    expect(stats).toEqual({
      waiting: 2,
      active: 1,
      completed: 0,
      failed: 0,
      delayed: 0,
    });
  });

  it('returns a single job by ID', async () => {
    prismaMock.job.findUnique.mockResolvedValue({ id: 'job-10' });

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const job = await service.getJob('job-10');

    expect(prismaMock.job.findUnique).toHaveBeenCalledWith({ where: { id: 'job-10' } });
    expect(job).toEqual({ id: 'job-10' });
  });

  it('returns jobs for a request ordered by createdAt', async () => {
    prismaMock.job.findMany.mockResolvedValue([{ id: 'job-11' }]);

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const jobs = await service.getJobsByRequest('req-10');

    expect(prismaMock.job.findMany).toHaveBeenCalledWith({
      where: { requestId: 'req-10' },
      orderBy: { createdAt: 'desc' },
    });
    expect(jobs).toEqual([{ id: 'job-11' }]);
  });

  it('retries a failed job and resets metadata', async () => {
    prismaMock.job.findUnique.mockResolvedValue({ id: 'job-1', bullJobId: 'bull-1' });
    queueMock.getJob.mockResolvedValue({ retry: vi.fn() });
    prismaMock.job.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.retryJob('job-1');

    expect(queueMock.getJob).toHaveBeenCalledWith('bull-1');
    expect(prismaMock.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: {
        status: 'pending',
        attempts: 0,
        errorMessage: null,
        stackTrace: null,
      },
    });
  });

  it('cancelJob, retryJob and hasBullJob resolve organize- ids on the import queue and every other id on the main queue', async () => {
    const remove = vi.fn();
    const retry = vi.fn();
    organizeQueueMock.getJob.mockResolvedValue({ remove, retry });
    queueMock.getJob.mockResolvedValue(null);
    prismaMock.job.findUnique.mockResolvedValue({ id: 'row-1', bullJobId: 'organize-row-1' });
    prismaMock.job.update.mockResolvedValue({});
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await service.cancelJob('row-1');
    await service.retryJob('row-1');
    expect(await service.hasBullJob('organize-row-1')).toBe(true);
    expect(organizeQueueMock.getJob.mock.calls).toEqual([['organize-row-1'], ['organize-row-1'], ['organize-row-1']]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(queueMock.getJob).not.toHaveBeenCalled();

    expect(await service.hasBullJob('next-release-dh-1')).toBe(false);
    prismaMock.job.findUnique.mockResolvedValue({ id: 'row-2', bullJobId: '42' });
    await service.cancelJob('row-2');
    expect(queueMock.getJob.mock.calls).toEqual([['next-release-dh-1'], ['42']]);
    expect(organizeQueueMock.getJob).toHaveBeenCalledTimes(3);
  });

  it('throws when retrying an unknown job', async () => {
    prismaMock.job.findUnique.mockResolvedValue(null);

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await expect(service.retryJob('missing')).rejects.toThrow('Job not found');
  });

  it('cancels jobs and removes Bull entry', async () => {
    prismaMock.job.findUnique.mockResolvedValue({ id: 'job-2', bullJobId: 'bull-2' });
    queueMock.getJob.mockResolvedValue({ remove: vi.fn() });
    prismaMock.job.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.cancelJob('job-2');

    expect(queueMock.getJob).toHaveBeenCalledWith('bull-2');
    expect(prismaMock.job.update).toHaveBeenCalledWith({
      where: { id: 'job-2' },
      data: { status: 'cancelled' },
    });
  });

  it('adds and removes repeatable jobs', async () => {
    queueMock.add.mockResolvedValue({});
    queueMock.removeRepeatable.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await service.addRepeatableJob('audible_refresh', { scheduledJobId: 'sched-1' }, '0 0 * * *', 'scheduled-1');
    await service.removeRepeatableJob('audible_refresh', '0 0 * * *', 'scheduled-1');

    expect(queueMock.add).toHaveBeenCalledWith(
      'audible_refresh',
      { scheduledJobId: 'sched-1' },
      { repeat: { cron: '0 0 * * *' }, jobId: 'scheduled-1' }
    );
    expect(queueMock.removeRepeatable).toHaveBeenCalledWith('audible_refresh', {
      cron: '0 0 * * *',
      jobId: 'scheduled-1',
    });
  });

  it('repeatables are added, listed and removed on audiobook-jobs only', async () => {
    queueMock.add.mockResolvedValue({});
    queueMock.getRepeatableJobs.mockResolvedValue([]);
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await service.addRepeatableJob('retry_failed_imports', {}, '0 */6 * * *', 'scheduled-2');
    await service.getRepeatableJobs();
    await service.removeRepeatableJob('retry_failed_imports', '0 */6 * * *', 'scheduled-2');

    expect(queueMock.add).toHaveBeenCalledTimes(1);
    expect(queueMock.getRepeatableJobs).toHaveBeenCalledTimes(1);
    expect(queueMock.removeRepeatable).toHaveBeenCalledTimes(1);
    expect(organizeQueueMock.add).not.toHaveBeenCalled();
    expect(organizeQueueMock.getRepeatableJobs).not.toHaveBeenCalled();
    expect(organizeQueueMock.removeRepeatable).not.toHaveBeenCalled();
  });

  it('creates job records for timer-triggered jobs', async () => {
    prismaMock.job.findFirst.mockResolvedValue(null);
    prismaMock.job.create.mockResolvedValue({ id: 'job-3' });
    prismaMock.scheduledJob.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const payload = await (service as any).ensureJobRecord(
      { id: 'bull-3', data: { scheduledJobId: 'sched-3' } },
      'audible_refresh'
    );

    expect(prismaMock.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bullJobId: 'bull-3',
          type: 'audible_refresh',
        }),
      })
    );
    expect(prismaMock.scheduledJob.update).toHaveBeenCalledWith({
      where: { id: 'sched-3' },
      data: { lastRun: expect.any(Date) },
    });
    expect(payload.jobId).toBe('job-3');
  });

  it('returns existing job IDs for scheduled jobs already in the database', async () => {
    prismaMock.job.findFirst.mockResolvedValue({ id: 'job-4' });
    prismaMock.scheduledJob.update.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const payload = await (service as any).ensureJobRecord(
      { id: 'bull-4', data: { scheduledJobId: 'sched-4' } },
      'cleanup_seeded_torrents'
    );

    expect(payload.jobId).toBe('job-4');
    expect(prismaMock.scheduledJob.update).toHaveBeenCalledWith({
      where: { id: 'sched-4' },
      data: { lastRun: expect.any(Date) },
    });
  });

  it('returns payload unchanged when jobId already exists', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const payload = await (service as any).ensureJobRecord(
      { id: 'bull-5', data: { jobId: 'job-5' } },
      'audible_refresh'
    );

    expect(payload.jobId).toBe('job-5');
    expect(prismaMock.job.findFirst).not.toHaveBeenCalled();
  });

  it('updates job metadata on lifecycle events', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const updateSpy = vi.spyOn(service as any, 'updateJobInDatabase').mockResolvedValue(undefined);

    const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

    const job = { id: 'bull-10' };
    await handlers.active(job);
    await handlers.completed(job, { ok: true });
    await handlers.stalled(job);

    expect(updateSpy).toHaveBeenCalledWith(job, 'active');
    expect(updateSpy).toHaveBeenCalledWith(job, 'completed', { ok: true });
    expect(updateSpy).toHaveBeenCalledWith(job, 'stuck');
  });

  describe('permanent-failure handlers', () => {
    const notCancelled = { id: 'req-1', deletedAt: null, status: { not: 'cancelled' } };

    const fireFailed = async (name: string, data: Record<string, unknown>) => {
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      new JobQueueService();
      const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));
      await handlers.failed({ id: 'bull-11', name, data, attemptsMade: 3 }, new Error(`${name} failed`));
    };

    it('marks monitor download failures and updates request status', async () => {
      prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.downloadHistory.update.mockResolvedValue({});

      await fireFailed('monitor_download', { requestId: 'req-1', downloadHistoryId: 'hist-1' });

      expect(prismaMock.request.updateMany).toHaveBeenCalledWith({
        where: notCancelled,
        data: expect.objectContaining({ status: 'failed', errorMessage: 'monitor_download failed' }),
      });
      expect(prismaMock.downloadHistory.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'hist-1' },
          data: expect.objectContaining({ downloadStatus: 'failed' }),
        })
      );
    });

    it('leaves a cancelled or deleted request alone when monitor_download fails', async () => {
      // The conditional write matches no row: cancelled or deleted
      prismaMock.request.updateMany.mockResolvedValue({ count: 0 });

      await fireFailed('monitor_download', { requestId: 'req-1', downloadHistoryId: 'hist-1' });

      // Main overwrote the cancel with a plain update
      expect(prismaMock.request.update).not.toHaveBeenCalled();
      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: notCancelled }));
      expect(prismaMock.downloadHistory.update).not.toHaveBeenCalled();
    });

    it('marks the request failed when download_torrent fails permanently', async () => {
      prismaMock.request.updateMany.mockResolvedValue({ count: 1 });

      await fireFailed('download_torrent', { requestId: 'req-1' });

      expect(prismaMock.request.updateMany).toHaveBeenCalledWith({
        where: notCancelled,
        data: expect.objectContaining({ status: 'failed', errorMessage: 'download_torrent failed' }),
      });
    });

    it('puts an organize request cut twice (stall limit) back to awaiting_import', async () => {
      prismaMock.request.findFirst.mockResolvedValue({ importAttempts: 0, maxImportRetries: 5 });
      prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      new JobQueueService();
      const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

      const data = { requestId: 'req-1', audiobookId: 'book-1', downloadPath: '/downloads/x', downloadHistoryId: 'hist-1' };
      await handlers.failed({ id: 'bull-12', name: 'organize_files', data, attemptsMade: 0 }, new Error('job stalled more than allowable limit'));

      expect(prismaMock.request.updateMany).toHaveBeenCalledWith({
        where: { id: 'req-1', status: 'processing', deletedAt: null, importAttempts: 0 },
        data: expect.objectContaining({ status: 'awaiting_import', importAttempts: 1 }),
      });
    });

    it('a stall-limit failure on the import queue resets the request and marks that row only', async () => {
      prismaMock.request.findFirst.mockResolvedValue({ importAttempts: 0, maxImportRetries: 5 });
      prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      new JobQueueService();
      const handlers = Object.fromEntries(organizeQueueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

      const data = { requestId: 'req-1', audiobookId: 'book-1', downloadPath: '/downloads/x', downloadHistoryId: 'hist-1' };
      await handlers.failed({ id: 'organize-row-9', name: 'organize_files', data, attemptsMade: 0 }, new Error('job stalled more than allowable limit'));

      expect(prismaMock.request.updateMany).toHaveBeenCalledWith({
        where: { id: 'req-1', status: 'processing', deletedAt: null, importAttempts: 0 },
        data: expect.objectContaining({ status: 'awaiting_import', importAttempts: 1 }),
      });
      expect(prismaMock.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { bullJobId: 'organize-row-9' } }));
    });

    it('leaves a cancelled or deleted request alone when download_torrent fails', async () => {
      prismaMock.request.updateMany.mockResolvedValue({ count: 0 });

      await fireFailed('download_torrent', { requestId: 'req-1' });

      // Main overwrote the cancel with a plain update
      expect(prismaMock.request.update).not.toHaveBeenCalled();
      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: notCancelled }));
    });
  });

  it('updates database fields for completed jobs', async () => {
    prismaMock.job.updateMany.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await (service as any).updateJobInDatabase({ id: 'bull-12' }, 'completed', { result: true }, 'err', 'stack');

    expect(prismaMock.job.updateMany).toHaveBeenCalledWith({
      where: { bullJobId: 'bull-12' },
      data: expect.objectContaining({
        status: 'completed',
        result: { result: true },
        errorMessage: 'err',
        stackTrace: 'stack',
      }),
    });
  });

  it('sets startedAt when jobs become active', async () => {
    prismaMock.job.updateMany.mockResolvedValue({});

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    await (service as any).updateJobInDatabase({ id: 'bull-13' }, 'active');

    expect(prismaMock.job.updateMany).toHaveBeenCalledWith({
      where: { bullJobId: 'bull-13', status: { not: 'completed' } },
      data: expect.objectContaining({
        status: 'active',
        startedAt: expect.any(Date),
      }),
    });
  });

  it('swallows database errors when updating job status', async () => {
    prismaMock.job.updateMany.mockRejectedValue(new Error('db down'));

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await expect((service as any).updateJobInDatabase({ id: 'bull-14' }, 'completed')).resolves.toBeUndefined();
  });

  it('registers processors for supported job types', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    new JobQueueService();

    const jobTypes = queueMock.process.mock.calls.map(([type]) => type);
    expect(jobTypes).toContain('search_indexers');
    expect(jobTypes).toContain('download_torrent');
    expect(jobTypes).toContain('monitor_download');
    expect(jobTypes).toContain('audible_refresh');
  });

  it('invokes processor handlers for registered jobs', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    new JobQueueService();

    const handlers = [...queueMock.process.mock.calls, ...organizeQueueMock.process.mock.calls].map((call) => call[2] || call[1]);
    for (const handler of handlers) {
      await handler({ id: 'bull-processor', data: { jobId: 'job-processor', scheduledJobId: 'sched-1' } });
    }

    expect(processorsMock.processSearchIndexers).toHaveBeenCalled();
    expect(processorsMock.processDownloadTorrent).toHaveBeenCalled();
    expect(processorsMock.processMonitorDownload).toHaveBeenCalled();
    expect(processorsMock.processOrganizeFiles).toHaveBeenCalled();
    expect(processorsMock.processScanPlex).toHaveBeenCalled();
    expect(processorsMock.processPlexRecentlyAddedCheck).toHaveBeenCalled();
    expect(processorsMock.processMonitorRssFeeds).toHaveBeenCalled();
    expect(processorsMock.processAudibleRefresh).toHaveBeenCalled();
    expect(processorsMock.processRetryMissingTorrents).toHaveBeenCalled();
    expect(processorsMock.processRetryFailedImports).toHaveBeenCalled();
    expect(processorsMock.processCleanupSeededTorrents).toHaveBeenCalled();
    expect(processorsMock.processSyncShelves).toHaveBeenCalled();
    expect(processorsMock.processCheckWatchedLists).toHaveBeenCalled();
  });

  it('hands Bull\'s attempt counts to the search and download processors (#332 closing notification)', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    new JobQueueService();

    const handlerFor = (type: string) => {
      const call = queueMock.process.mock.calls.find(([name]) => name === type)!;
      return call[2] || call[1];
    };
    const job = { id: 'bull-attempt', data: { jobId: 'job-attempt' }, attemptsMade: 2, opts: { attempts: 3 } };
    await handlerFor('search_indexers')(job);
    await handlerFor('download_torrent')(job);

    expect(processorsMock.processSearchIndexers).toHaveBeenCalledWith(job.data, { attemptsMade: 2, attempts: 3 });
    expect(processorsMock.processDownloadTorrent).toHaveBeenCalledWith(job.data, { attemptsMade: 2, attempts: 3 });
  });

  it('returns repeatable jobs from the queue', async () => {
    queueMock.getRepeatableJobs.mockResolvedValue([{ key: 'job-1' }]);

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const jobs = await service.getRepeatableJobs();

    expect(queueMock.getRepeatableJobs).toHaveBeenCalled();
    expect(jobs).toEqual([{ key: 'job-1' }]);
  });

  it('returns active jobs from prisma using Bull job IDs', async () => {
    queueMock.getActive.mockResolvedValue([{ id: 'bull-20' }, { id: 'bull-21' }]);
    prismaMock.job.findMany.mockResolvedValue([{ id: 'job-20' }]);

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const jobs = await service.getActiveJobs();

    expect(prismaMock.job.findMany).toHaveBeenCalledWith({
      where: { bullJobId: { in: ['bull-20', 'bull-21'] } },
    });
    expect(jobs).toEqual([{ id: 'job-20' }]);
  });

  it('returns failed jobs with limit', async () => {
    prismaMock.job.findMany.mockResolvedValue([{ id: 'job-30' }]);

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();
    const jobs = await service.getFailedJobs(10);

    expect(prismaMock.job.findMany).toHaveBeenCalledWith({
      where: { status: 'failed' },
      orderBy: { updatedAt: 'desc' },
      take: 10,
    });
    expect(jobs).toEqual([{ id: 'job-30' }]);
  });

  it('throws when cancelling unknown jobs', async () => {
    prismaMock.job.findUnique.mockResolvedValue(null);

    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await expect(service.cancelJob('missing')).rejects.toThrow('Job not found');
  });

  it('pauses and resumes the queue', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await service.pauseQueue();
    await service.resumeQueue();

    expect(queueMock.pause).toHaveBeenCalled();
    expect(queueMock.resume).toHaveBeenCalled();
    expect(organizeQueueMock.pause).toHaveBeenCalled();
    expect(organizeQueueMock.resume).toHaveBeenCalled();
  });

  describe('shutdown support', () => {
    const stoppingSlot = Symbol.for('rmab.process.stopping');
    const store = globalThis as unknown as Record<symbol, unknown>;

    afterEach(() => {
      delete store[stoppingSlot];
    });

    it('starts no processors on either queue when built while the app is stopping; both still get their event handlers', async () => {
      const { markProcessStopping } = await import('@/lib/utils/process-stopping');
      markProcessStopping();
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      new JobQueueService();

      expect(queueMock.process).not.toHaveBeenCalled();
      expect(organizeQueueMock.process).not.toHaveBeenCalled();
      expect(queueMock.on).toHaveBeenCalledWith('failed', expect.any(Function));
      expect(organizeQueueMock.on).toHaveBeenCalledWith('failed', expect.any(Function));
    });

    it('tracks jobs running in this process through the local active event', async () => {
      prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      const service = new JobQueueService();
      const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

      let finish!: () => void;
      const running = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await handlers.active({ id: 'bull-20', name: 'organize_files', data: { requestId: 'req-9' } }, running);

      const target = service.shutdownTarget();
      expect(target.activeJobs()).toEqual([{ id: 'bull-20', name: 'organize_files', requestId: 'req-9' }]);

      finish();
      await running;
      await Promise.resolve();
      expect(target.activeJobs()).toEqual([]);
    });

    it('flushes job-row writes started by queue events', async () => {
      let release!: () => void;
      prismaMock.job.updateMany.mockReturnValue(new Promise((resolve) => {
        release = () => resolve({ count: 1 });
      }));
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      const service = new JobQueueService();
      const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

      void handlers.completed({ id: 'bull-21' }, { ok: true });
      let flushed = false;
      const flush = service.shutdownTarget().flushJobWrites().then(() => {
        flushed = true;
      });
      await Promise.resolve();
      expect(flushed).toBe(false);

      release();
      await flush;
      expect(flushed).toBe(true);
    });

    it('ignores a failed event without a job (removed before the stall check read it)', async () => {
      const { JobQueueService } = await import('@/lib/services/job-queue.service');
      new JobQueueService();
      const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

      await expect(handlers.failed(null, new Error('job stalled more than allowable limit'))).resolves.toBeUndefined();
      expect(prismaMock.job.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.request.updateMany).not.toHaveBeenCalled();
    });

    it.each(['download_series_pack', 'monitor_series_pack', 'split_series_pack'])(
      'marks SeriesDownload failed when %s exhausts retries',
      async (jobName) => {
        markSeriesDownloadFailedMock.mockClear();
        const { JobQueueService } = await import('@/lib/services/job-queue.service');
        new JobQueueService();
        const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler]));

        await handlers.failed(
          { id: 'bull-sp-1', name: jobName, attemptsMade: 3, data: { seriesDownloadId: 'sd-99' } },
          new Error('Client unreachable')
        );

        expect(markSeriesDownloadFailedMock).toHaveBeenCalledWith('sd-99', 'Client unreachable');
      }
    );
  });

  it('closes the queue and disconnects redis', async () => {
    const { JobQueueService } = await import('@/lib/services/job-queue.service');
    const service = new JobQueueService();

    await service.close();

    expect(queueMock.close).toHaveBeenCalled();
    expect(organizeQueueMock.close).toHaveBeenCalled();
    expect(redisMock.disconnect).toHaveBeenCalled();
  });
});

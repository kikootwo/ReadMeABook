/**
 * Component: Import Queue Tests (audiobook-organize, the legacy forwarder, organize Bull ids)
 * Documentation: documentation/backend/services/jobs.md
 *
 * Reaches everything through JobQueueService and the processors it registers, so each
 * case shows the wiring as well as the behaviour.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
const processOrganizeFiles = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }));

const newQueueMock = vi.hoisted(() => () => ({
  on: vi.fn(),
  process: vi.fn(),
  add: vi.fn(),
  getJob: vi.fn(),
  setMaxListeners: vi.fn(),
}));
const queueMock = vi.hoisted(() => newQueueMock());
const organizeQueueMock = vi.hoisted(() => newQueueMock());
const QueueConstructor = vi.hoisted(() =>
  vi.fn(function Queue(name: string) {
    return name === 'audiobook-organize' ? organizeQueueMock : queueMock;
  })
);

vi.mock('bull', () => ({ default: QueueConstructor }));
vi.mock('ioredis', () => ({ default: vi.fn(function Redis() { return { setMaxListeners: vi.fn(), disconnect: vi.fn() }; }) }));
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => log, forJob: () => log } }));
vi.mock('@/lib/processors/organize-files.processor', () => ({ processOrganizeFiles }));

type Handler = (job: unknown) => Promise<unknown>;

async function startService() {
  const { JobQueueService } = await import('@/lib/services/job-queue.service');
  return new JobQueueService();
}

/** The organize_files processors registered on one queue: [concurrency, handler] */
function organizeProcessors(queue: typeof queueMock): Array<[number, Handler]> {
  return queue.process.mock.calls.filter(([name]) => name === 'organize_files').map(([, concurrency, handler]) => [concurrency, handler]);
}

/** The main queue's organize_files processor: the forwarder */
async function forwarder(): Promise<Handler> {
  await startService();
  return organizeProcessors(queueMock)[0][1];
}

const legacyData = { jobId: 'row-1', requestId: 'req-1', audiobookId: 'book-1', downloadPath: '/downloads/book' };
const legacyJob = (overrides: Record<string, unknown> = {}) => ({
  id: '41',
  name: 'organize_files',
  data: legacyData,
  opts: { priority: 9, attempts: 3 },
  attemptsMade: 1,
  ...overrides,
});

const sharedDefaults = {
  defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100, removeOnFail: 200 },
};

describe('import queue (#629)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const queue of [queueMock, organizeQueueMock]) for (const fn of Object.values(queue)) fn.mockReset();
    prismaMock.job.create.mockReset();
    prismaMock.job.update.mockReset();
    prismaMock.job.updateMany.mockReset();
    prismaMock.job.findUnique.mockReset();
    prismaMock.job.findMany.mockReset();
    processOrganizeFiles.mockClear();
  });

  it('audiobook-organize gets the shared defaults and one processor, organize_files at 2; the main queue gets the forwarder at 1 and no other organize processor', async () => {
    await startService();

    expect(QueueConstructor).toHaveBeenCalledWith('audiobook-jobs', expect.any(String), sharedDefaults);
    expect(QueueConstructor).toHaveBeenCalledWith('audiobook-organize', expect.any(String), sharedDefaults);
    expect(organizeQueueMock.process.mock.calls.map(([name, concurrency]) => [name, concurrency])).toEqual([['organize_files', 2]]);
    const mainOrganize = organizeProcessors(queueMock);
    expect(mainOrganize.map(([concurrency]) => concurrency)).toEqual([1]);

    // The import queue's processor imports; the main queue's only forwards
    const job = legacyJob();
    await organizeProcessors(organizeQueueMock)[0][1](job);
    expect(processOrganizeFiles).toHaveBeenCalledWith(legacyData, expect.objectContaining({ claimedBefore: false }));
    processOrganizeFiles.mockClear();
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: '41', status: 'pending' });
    prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
    await mainOrganize[0][1](job);
    expect(processOrganizeFiles).not.toHaveBeenCalled();
    expect(organizeQueueMock.add).toHaveBeenCalledTimes(1);
  });

  it("an import's row is created with Bull id organize-<row id> and added to audiobook-organize with that id; its events update that row only, never a row with a numeric id", async () => {
    prismaMock.job.create.mockImplementation(async ({ data }: { data: { id: string } }) => ({ id: data.id }));
    prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
    organizeQueueMock.add.mockResolvedValue({});
    const service = await startService();

    const rowId = await service.addOrganizeJob('req-1', 'book-1', '/downloads/book', undefined, true, ['a.mp3'], 'hist-1');

    expect(rowId).toMatch(/^[0-9a-f-]{36}$/);
    const bullJobId = `organize-${rowId}`;
    expect(prismaMock.job.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: rowId, bullJobId, requestId: 'req-1', type: 'organize_files', status: 'pending', priority: 8 }),
    });
    expect(organizeQueueMock.add).toHaveBeenCalledWith(
      'organize_files',
      expect.objectContaining({ jobId: rowId, requestId: 'req-1', cleanupSource: true, selectedFiles: ['a.mp3'], downloadHistoryId: 'hist-1' }),
      { priority: 8, jobId: bullJobId }
    );
    expect(queueMock.add).not.toHaveBeenCalled();
    expect(prismaMock.job.update).not.toHaveBeenCalled(); // no id write after the add

    const handlers = Object.fromEntries(organizeQueueMock.on.mock.calls.map(([event, handler]) => [event, handler]));
    await handlers.active({ id: bullJobId, name: 'organize_files', data: { requestId: 'req-1' } });
    await handlers.completed({ id: bullJobId }, { success: true });
    const wheres = prismaMock.job.updateMany.mock.calls.map(([args]) => args.where);
    // active never moves a row back from completed (#669)
    expect(wheres).toEqual([{ bullJobId, status: { not: 'completed' } }, { bullJobId }]);
  });

  it('an import is queued at priority 8 by default; an explicit priority (bulk import and the retry job: 9) reaches Bull and the row', async () => {
    prismaMock.job.create.mockImplementation(async ({ data }: { data: { id: string } }) => ({ id: data.id }));
    organizeQueueMock.add.mockResolvedValue({});
    const service = await startService();
    const { BACKGROUND_IMPORT_PRIORITY } = await import('@/lib/services/organize-queue');
    expect(BACKGROUND_IMPORT_PRIORITY).toBe(9);

    await service.addOrganizeJob('req-1', 'book-1', '/downloads/one');
    await service.addOrganizeJob('req-2', 'book-2', '/downloads/two', undefined, false, undefined, undefined, { priority: BACKGROUND_IMPORT_PRIORITY });

    expect(organizeQueueMock.add.mock.calls.map(([, data, opts]) => [data.requestId, opts.priority])).toEqual([['req-1', 8], ['req-2', 9]]);
    expect(prismaMock.job.create.mock.calls.map(([{ data }]) => [data.requestId, data.priority])).toEqual([['req-1', 8], ['req-2', 9]]);
  });

  it('forwards a legacy job: re-points the row before adding, keeps priority and remaining attempts; a rerun adds nothing new and leaves a finished row alone; a crash between re-point and add still adds once', async () => {
    const forward = await forwarder();
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: '41', status: 'pending' });
    prismaMock.job.updateMany.mockResolvedValue({ count: 1 });

    await expect(forward(legacyJob())).resolves.toEqual({ forwardedTo: 'organize-row-1' });
    expect(prismaMock.job.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', OR: [{ bullJobId: null }, { bullJobId: { not: 'organize-row-1' } }] },
      data: { bullJobId: 'organize-row-1', status: 'pending' },
    });
    expect(organizeQueueMock.add).toHaveBeenCalledWith('organize_files', legacyData, { jobId: 'organize-row-1', priority: 9, attempts: 2 });
    // Re-pointed first: the main queue's events for '41' (this forwarder completing) then match no row
    expect(prismaMock.job.updateMany.mock.invocationCallOrder[0]).toBeLessThan(organizeQueueMock.add.mock.invocationCallOrder[0]);
    expect(log.info).toHaveBeenCalledWith('Forwarded legacy organize_files job 41 to audiobook-organize as organize-row-1 (request req-1)');

    // Crash after the re-point, before the add: the rerun adds under the same fixed id (Bull keeps one job per id)
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: 'organize-row-1', status: 'pending' });
    await forward(legacyJob());
    expect(organizeQueueMock.add).toHaveBeenCalledTimes(2);
    expect(new Set(organizeQueueMock.add.mock.calls.map(([, , opts]) => opts.jobId))).toEqual(new Set(['organize-row-1']));

    // Forwarded and finished (the import job may be pruned by now): nothing is re-added or rewritten
    for (const status of ['completed', 'failed', 'cancelled']) {
      prismaMock.job.findUnique.mockResolvedValue({ bullJobId: 'organize-row-1', status });
      await expect(forward(legacyJob())).resolves.toEqual({ forwardedTo: 'organize-row-1' });
    }
    expect(organizeQueueMock.add).toHaveBeenCalledTimes(2);
    expect(prismaMock.job.updateMany).toHaveBeenCalledTimes(2);

    // Attempts left never drop below one; no priority on the old job = the import default
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: '41', status: 'failed' });
    await forward(legacyJob({ opts: {}, attemptsMade: 5 }));
    expect(organizeQueueMock.add).toHaveBeenLastCalledWith('organize_files', legacyData, { jobId: 'organize-row-1', priority: 8, attempts: 1 });
  });

  it('a forward whose add fails points the row back at the legacy id (so the main queue can still fail it) and the error propagates', async () => {
    const forward = await forwarder();
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: '41', status: 'pending' });
    prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
    organizeQueueMock.add.mockRejectedValueOnce(new Error('Redis connection lost'));

    await expect(forward(legacyJob())).rejects.toThrow('Redis connection lost');

    expect(prismaMock.job.updateMany.mock.calls.map(([args]) => args)).toEqual([
      { where: { id: 'row-1', OR: [{ bullJobId: null }, { bullJobId: { not: 'organize-row-1' } }] }, data: { bullJobId: 'organize-row-1', status: 'pending' } },
      { where: { id: 'row-1', bullJobId: 'organize-row-1' }, data: { bullJobId: '41' } },
    ]);
    expect(prismaMock.job.updateMany.mock.invocationCallOrder[1]).toBeGreaterThan(organizeQueueMock.add.mock.invocationCallOrder[0]);

    // The restore write failing too: the add's error still reaches Bull
    organizeQueueMock.add.mockRejectedValueOnce(new Error('Redis connection lost'));
    prismaMock.job.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('database down'));
    await expect(forward(legacyJob())).rejects.toThrow('Redis connection lost');
  });

  it('a rerun whose add fails leaves a row an earlier run already forwarded alone (it belongs to the live import) and the error propagates', async () => {
    const forward = await forwarder();
    // An earlier run re-pointed the row and its add went through: this run's re-point changes nothing
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: 'organize-row-1', status: 'processing' });
    prismaMock.job.updateMany.mockResolvedValue({ count: 0 });
    organizeQueueMock.add.mockRejectedValueOnce(new Error('Redis connection lost'));

    await expect(forward(legacyJob())).rejects.toThrow('Redis connection lost');

    expect(prismaMock.job.updateMany.mock.calls.map(([args]) => args)).toEqual([
      { where: { id: 'row-1', OR: [{ bullJobId: null }, { bullJobId: { not: 'organize-row-1' } }] }, data: { bullJobId: 'organize-row-1', status: 'pending' } },
    ]);
  });

  it('the re-point matches a row whose bull id is NULL', async () => {
    const forward = await forwarder();
    prismaMock.job.findUnique.mockResolvedValue({ bullJobId: null, status: 'pending' });
    prismaMock.job.updateMany.mockResolvedValue({ count: 1 });

    await forward(legacyJob());

    const [{ where }] = prismaMock.job.updateMany.mock.calls[0];
    // A bare { not: id } would skip NULL in SQL: the row whose post-add id write failed
    expect(where.OR).toContainEqual({ bullJobId: null });
    expect(where.id).toBe('row-1');
    expect(organizeQueueMock.add).toHaveBeenCalledTimes(1);
  });

  it('a legacy job with no row id is forwarded as organize-legacy-<id> and writes no row', async () => {
    const forward = await forwarder();
    const noRow = { requestId: 'req-1', audiobookId: 'book-1', downloadPath: '/downloads/book' };

    await expect(forward(legacyJob({ id: '77', data: noRow }))).resolves.toEqual({ forwardedTo: 'organize-legacy-77' });

    expect(prismaMock.job.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.job.updateMany).not.toHaveBeenCalled();
    expect(organizeQueueMock.add).toHaveBeenCalledWith('organize_files', noRow, { jobId: 'organize-legacy-77', priority: 9, attempts: 2 });
  });

  describe('one import of a request at a time in this process', () => {
    /** A processOrganizeFiles run that waits until the test settles it */
    function holdImport() {
      let settle!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
      processOrganizeFiles.mockImplementationOnce(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
      return () => settle;
    }
    const importJob = (id: string, requestId = 'req-1') => ({ id, name: 'organize_files', data: { ...legacyData, jobId: `row-${id}`, requestId } });
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    beforeEach(() => {
      processOrganizeFiles.mockResolvedValue({ success: true }); // the config's mockReset clears the hoisted default
    });

    it('two jobs for one request started together: one imports, the other imports nothing, writes nothing and completes; once the first ends a later job imports again', async () => {
      await startService();
      const handler = organizeProcessors(organizeQueueMock)[0][1];

      for (const outcome of ['resolve', 'reject'] as const) {
        processOrganizeFiles.mockClear();
        log.info.mockClear();
        const first = holdImport();
        const a = handler(importJob('organize-a'));
        const b = handler(importJob('organize-b'));

        await expect(b).resolves.toEqual({ success: true, message: 'Import already running, not started again', requestId: 'req-1' });
        await flush();
        expect(processOrganizeFiles).toHaveBeenCalledTimes(1);
        expect(processOrganizeFiles).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'row-organize-a' }), expect.anything());
        expect(log.info).toHaveBeenCalledWith('Import for request req-1 is already running, not starting another');
        expect(prismaMock.request.update).not.toHaveBeenCalled();
        expect(prismaMock.request.updateMany).not.toHaveBeenCalled();
        expect(prismaMock.job.updateMany).not.toHaveBeenCalled();

        // Another request is not held up by it
        await expect(handler(importJob('organize-c', 'req-2'))).resolves.toEqual({ success: true });

        // The first ends (success or failure): a later job for the request is no longer refused
        if (outcome === 'resolve') {
          first().resolve({ success: true, message: 'imported' });
          await expect(a).resolves.toEqual({ success: true, message: 'imported' });
        } else {
          first().reject(new Error('copy failed'));
          await expect(a).rejects.toThrow('copy failed');
        }
        processOrganizeFiles.mockClear();
        await expect(handler(importJob('organize-d'))).resolves.toEqual({ success: true });
        expect(processOrganizeFiles).toHaveBeenCalledTimes(1);
      }
    });

    it("a refused job from another folder logs a warning naming both folders and that its own was not imported; the same folder logs today's info line; the result is the same", async () => {
      await startService();
      const handler = organizeProcessors(organizeQueueMock)[0][1];
      const first = holdImport();
      const a = handler(importJob('organize-a'));
      await flush();
      const refused = { success: true, message: 'Import already running, not started again', requestId: 'req-1' };

      try {
        const other = importJob('organize-b');
        await expect(handler({ ...other, data: { ...other.data, downloadPath: '/downloads/manual pick' } })).resolves.toEqual(refused);
        expect(log.warn).toHaveBeenCalledWith(
          "Import for request req-1 is already running from /downloads/book, not starting another; this job's folder /downloads/manual pick was not imported"
        );
        expect(log.info).not.toHaveBeenCalledWith('Import for request req-1 is already running, not starting another');

        log.warn.mockClear();
        await expect(handler(importJob('organize-c'))).resolves.toEqual(refused);
        expect(log.info).toHaveBeenCalledWith('Import for request req-1 is already running, not starting another');
        expect(log.warn).not.toHaveBeenCalled();
        expect(processOrganizeFiles).toHaveBeenCalledTimes(1);
      } finally {
        // End the running import even when a check fails, so the request is not left claimed for the next case
        first().resolve({ success: true });
        await a;
      }
    });

    it('a stall replay of the same Bull job is not refused, and the request stays claimed until both copies end', async () => {
      await startService();
      const handler = organizeProcessors(organizeQueueMock)[0][1];
      const first = holdImport();
      const replay = holdImport();

      const a1 = handler(importJob('organize-a'));
      // Vitest hands the real module to the second of two same-tick imports of a mocked one: start the replay a tick later
      await flush();
      const a2 = handler(importJob('organize-a'));
      await flush();
      expect(processOrganizeFiles).toHaveBeenCalledTimes(2);

      first().resolve({ success: true });
      await a1;
      // The replay still runs: a different job is still refused
      await expect(handler(importJob('organize-b'))).resolves.toMatchObject({ message: 'Import already running, not started again' });

      replay().resolve({ success: true });
      await a2;
      await expect(handler(importJob('organize-b'))).resolves.toEqual({ success: true });
      expect(processOrganizeFiles).toHaveBeenCalledTimes(3);
    });
  });

  describe('an import run again after it was interrupted (#679)', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** A Bull job whose data lives in "Redis": update() replaces it, as Bull's updateData script does */
    function bullJob(id: string, data: Record<string, unknown> = {}) {
      const job = {
        id,
        name: 'organize_files',
        data: { ...legacyData, jobId: `row-${id}`, requestId: 'req-9', ...data } as Record<string, unknown>,
        update: vi.fn(async (next: Record<string, unknown>) => { job.data = next; }),
      };
      return job;
    }
    const runArg = (call = 0) => processOrganizeFiles.mock.calls[call][1] as { claimedBefore: boolean; markClaimed: () => Promise<void>; markDelivered: () => Promise<void> };
    beforeEach(() => {
      processOrganizeFiles.mockResolvedValue({ success: true });
    });

    it('a first run is not a rerun, and its mark lands in the job data the same Bull job is run again with', async () => {
      await startService();
      const handler = organizeProcessors(organizeQueueMock)[0][1];
      const job = bullJob('organize-r');

      await handler(job);
      expect(runArg(0).claimedBefore).toBe(false);
      await runArg(0).markClaimed();
      expect(job.update).toHaveBeenCalledWith({ ...legacyData, jobId: 'row-organize-r', requestId: 'req-9', importClaimed: true });

      // Killed, left active at a stop, or retried by Bull: the same job, with the data it saved
      await handler(job);
      expect(runArg(1).claimedBefore).toBe(true);

      // Delivered: the mark is cleared, so a later run of the job keeps the completed-status test
      await runArg(1).markDelivered();
      expect(job.data).toEqual({ ...legacyData, jobId: 'row-organize-r', requestId: 'req-9', importClaimed: false });
      await handler(job);
      expect(runArg(2).claimedBefore).toBe(false);
    });

    it('a job that carries no mark (a second import, or a job queued by 1.3.0) is not a rerun', async () => {
      await startService();
      const handler = organizeProcessors(organizeQueueMock)[0][1];

      await handler(bullJob('organize-s', { importClaimed: false }));
      await handler(bullJob('organize-t'));
      expect(runArg(0).claimedBefore).toBe(false);
      expect(runArg(1).claimedBefore).toBe(false);
    });

    it('a stall replay while the first copy still runs here keeps the completed-status test', async () => {
      await startService();
      const handler = organizeProcessors(organizeQueueMock)[0][1];
      let settle!: (value: unknown) => void;
      processOrganizeFiles.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
      const job = bullJob('organize-u');

      const first = handler(job);
      await flush();
      await runArg(0).markClaimed();
      // Vitest hands the real module to the second of two same-tick imports of a mocked one: a tick apart
      await handler(job);
      expect(runArg(1).claimedBefore).toBe(false);

      // The first copy delivers the request (clearing the mark) and ends: a replay that starts now is no rerun either
      await runArg(0).markDelivered();
      settle({ success: true });
      await first;
      await handler(job);
      expect(runArg(2).claimedBefore).toBe(false);
    });
  });

  describe('findQueuedImport (hasQueuedImport)', () => {
    const bullJob = (state: string, name = 'organize_files', requestId = 'req-1') => ({ name, data: { requestId }, getState: vi.fn().mockResolvedValue(state) });
    /** Bull jobs by id on each queue; an id not listed is gone (getJob gives null) */
    function bullHolds(organize: Record<string, string>, main: Record<string, string> = {}) {
      organizeQueueMock.getJob.mockImplementation(async (id: string) => (organize[id] ? bullJob(organize[id]) : null));
      queueMock.getJob.mockImplementation(async (id: string) => (main[id] ? bullJob(main[id]) : null));
    }

    it('findQueuedImport: true for a waiting, delayed, active, paused or stuck organize-<row> job, and for a legacy id waiting on the main queue; true for a row reading failed while Bull retries it; false when the job is completed, failed or gone', async () => {
      const service = await startService();
      prismaMock.job.findMany.mockResolvedValue([{ id: 'row-1', bullJobId: 'organize-row-1' }]);

      // 'stuck' is what getState() answers when a job moved between its reads: counted as queued
      for (const state of ['waiting', 'delayed', 'active', 'paused', 'stuck']) {
        bullHolds({ 'organize-row-1': state });
        await expect(service.hasQueuedImport('req-1')).resolves.toBe(true);
      }
      for (const state of ['completed', 'failed']) {
        bullHolds({ 'organize-row-1': state });
        await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);
      }
      bullHolds({});
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);

      // The newest five import rows of the request, whatever their row status: Bull decides
      expect(prismaMock.job.findMany).toHaveBeenLastCalledWith({
        where: { requestId: 'req-1', type: 'organize_files' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 5,
        select: { id: true, bullJobId: true },
      });

      // A row that reads failed while Bull waits to retry it (an older row's job is long gone)
      prismaMock.job.findMany.mockResolvedValue([{ id: 'row-2', bullJobId: 'organize-row-2' }, { id: 'row-1', bullJobId: 'organize-row-1' }]);
      bullHolds({ 'organize-row-2': 'delayed' });
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(true);

      // A 1.3.0 job not yet forwarded: its numeric id waits on the main queue
      prismaMock.job.findMany.mockResolvedValue([{ id: 'row-3', bullJobId: '41' }]);
      bullHolds({}, { 41: 'waiting' });
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(true);
      expect(queueMock.getJob).toHaveBeenCalledWith('41');
      bullHolds({}, { 41: 'completed' });
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);

      // No import row at all
      prismaMock.job.findMany.mockResolvedValue([]);
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);
    });

    it('a job at a stored id that is not an organize_files job for this request is not its import (Bull ids restart after a Redis reset); the other rows are still read', async () => {
      const service = await startService();
      prismaMock.job.findMany.mockResolvedValue([{ id: 'row-3', bullJobId: '57' }, { id: 'row-2', bullJobId: 'organize-row-2' }]);

      // A paced search waiting at the old numeric id, another request's import on either queue: not queued
      queueMock.getJob.mockImplementation(async () => bullJob('waiting', 'search_indexers'));
      organizeQueueMock.getJob.mockImplementation(async () => null);
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);
      queueMock.getJob.mockImplementation(async () => bullJob('waiting', 'organize_files', 'req-other'));
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);
      queueMock.getJob.mockImplementation(async () => null);
      organizeQueueMock.getJob.mockImplementation(async () => bullJob('active', 'organize_files', 'req-other'));
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);
      organizeQueueMock.getJob.mockImplementation(async () => bullJob('active', 'download_torrent'));
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(false);

      // Past the unrelated job at '57', the next row's real import is found
      queueMock.getJob.mockImplementation(async () => bullJob('waiting', 'search_indexers'));
      organizeQueueMock.getJob.mockImplementation(async (id: string) => (id === 'organize-row-2' ? bullJob('delayed') : null));
      await expect(service.hasQueuedImport('req-1')).resolves.toBe(true);
    });

    it('fails closed: an error from the database, Redis or Bull reaches the caller and is never read as "not queued"', async () => {
      const service = await startService();
      prismaMock.job.findMany.mockRejectedValueOnce(new Error('database down'));
      await expect(service.hasQueuedImport('req-1')).rejects.toThrow('database down');

      prismaMock.job.findMany.mockResolvedValue([{ id: 'row-1', bullJobId: 'organize-row-1' }]);
      organizeQueueMock.getJob.mockRejectedValueOnce(new Error('Redis connection lost'));
      await expect(service.hasQueuedImport('req-1')).rejects.toThrow('Redis connection lost');

      organizeQueueMock.getJob.mockResolvedValueOnce({ name: 'organize_files', data: { requestId: 'req-1' }, getState: vi.fn().mockRejectedValue(new Error('Redis timeout')) });
      await expect(service.hasQueuedImport('req-1')).rejects.toThrow('Redis timeout');
    });
  });
});

/**
 * Component: Job row status after very short jobs, retries and duplicate adds (#669)
 * Documentation: documentation/backend/services/jobs.md
 *
 * The `jobs` rows live in a small in-memory table behind the prisma mock, so each test
 * reads the status a row really ends with after the queue events have been handled.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
const queueMock = vi.hoisted(() => ({
  name: 'audiobook-jobs',
  on: vi.fn(),
  process: vi.fn(),
  add: vi.fn(),
  setMaxListeners: vi.fn(),
  close: vi.fn(),
}));
const redisMock = vi.hoisted(() => ({ setMaxListeners: vi.fn(), disconnect: vi.fn() }));

vi.mock('bull', () => ({ default: vi.fn(function Queue() { return queueMock; }) }));
vi.mock('ioredis', () => ({ default: vi.fn(function Redis() { return redisMock; }) }));
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => log, forJob: () => log } }));

interface Row {
  id: string;
  bullJobId: string | null;
  status: string;
  [field: string]: unknown;
}
type Where = Record<string, unknown>;
type FakeJob = { id: string; name?: string; data?: Record<string, unknown> };
type Handler = (job: FakeJob, arg?: unknown) => Promise<void>;

let rows: Row[];

const matches = (row: Row, where: Where): boolean =>
  Object.entries(where).every(([field, want]) => {
    if (field === 'OR') return (want as Where[]).some((arm) => matches(row, arm));
    if (want !== null && typeof want === 'object' && 'not' in want) return row[field] !== (want as { not: unknown }).not;
    return row[field] === want;
  });

const applyUpdateMany = ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
  const hit = rows.filter((row) => matches(row, where));
  for (const row of hit) Object.assign(row, data);
  return { count: hit.length };
};

const rowById = (id: string) => rows.find((row) => row.id === id) as Row;

async function startService() {
  const { JobQueueService } = await import('@/lib/services/job-queue.service');
  const service = new JobQueueService();
  const handlers = Object.fromEntries(queueMock.on.mock.calls.map(([event, handler]) => [event, handler])) as Record<string, Handler>;
  return { service, handlers };
}

const notify = (service: { addNotificationJob: (...args: string[]) => Promise<string> }) =>
  service.addNotificationJob('request_available', 'req-1', 'Title', 'Author', 'reader');

describe('job row status (#669)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    prismaMock.job.create.mockImplementation(async ({ data }: { data: Partial<Row> }) => {
      const row = { id: `row-${rows.length + 1}`, ...data } as Row;
      rows.push(row);
      return row;
    });
    prismaMock.job.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) =>
      Object.assign(rowById(where.id), data)
    );
    prismaMock.job.updateMany.mockImplementation(async (args: { where: Where; data: Record<string, unknown> }) => applyUpdateMany(args));
  });

  describe('a job that runs before addJob has written its Bull id', () => {
    it('completed: the row ends completed with a finish time', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockImplementation(async (name: string, data: Record<string, unknown>) => {
        const job = { id: '7', name, data };
        await handlers.active(job, Promise.resolve());
        await handlers.completed(job, { sent: true });
        return job;
      });

      const rowId = await notify(service);

      expect(rowById(rowId)).toMatchObject({ bullJobId: '7', status: 'completed', result: { sent: true } });
      expect(rowById(rowId).completedAt).toBeInstanceOf(Date);
    });

    it('failed: the row ends failed with the error and a finish time', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockImplementation(async (name: string, data: Record<string, unknown>) => {
        const job = { id: '8', name, data };
        await handlers.active(job, Promise.resolve());
        await handlers.failed(job, new Error('webhook refused'));
        return job;
      });

      const rowId = await notify(service);

      expect(rowById(rowId)).toMatchObject({ bullJobId: '8', status: 'failed', errorMessage: 'webhook refused' });
      expect(rowById(rowId).completedAt).toBeInstanceOf(Date);
    });

    it('active: the row reads active with a start time', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockImplementation(async (name: string, data: Record<string, unknown>) => {
        const job = { id: '9', name, data };
        await handlers.active(job, Promise.resolve());
        return job;
      });

      const rowId = await notify(service);

      expect(rowById(rowId)).toMatchObject({ bullJobId: '9', status: 'active' });
      expect(rowById(rowId).startedAt).toBeInstanceOf(Date);
    });
  });

  describe('writes never go backwards', () => {
    it('an active write still in flight when the job completes: the row ends completed', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockResolvedValue({ id: '10' });
      const rowId = await notify(service);
      const job = { id: '10', name: 'send_notification', data: { jobId: rowId } };

      let releaseActive: (() => void) | undefined;
      prismaMock.job.updateMany.mockImplementationOnce(async (args: { where: Where; data: Record<string, unknown> }) => {
        await new Promise<void>((resolve) => { releaseActive = resolve; });
        return applyUpdateMany(args);
      });
      const active = handlers.active(job, Promise.resolve());
      await vi.waitFor(() => expect(releaseActive).toBeDefined());
      const completed = handlers.completed(job, { sent: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseActive?.();
      await Promise.all([active, completed]);

      expect(rowById(rowId).status).toBe('completed');
      // Nothing is kept per job once its writes are done
      expect((service as unknown as { rowWrites: { tails: Map<string, unknown> } }).rowWrites.tails.size).toBe(0);
    });

    it('an active write still in flight when the last attempt fails: the row ends failed', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockResolvedValue({ id: '13' });
      const rowId = await notify(service);
      const job = { id: '13', name: 'send_notification', data: { jobId: rowId } };

      let releaseActive: (() => void) | undefined;
      prismaMock.job.updateMany.mockImplementationOnce(async (args: { where: Where; data: Record<string, unknown> }) => {
        await new Promise<void>((resolve) => { releaseActive = resolve; });
        return applyUpdateMany(args);
      });
      const active = handlers.active(job, Promise.resolve());
      await vi.waitFor(() => expect(releaseActive).toBeDefined());
      // The "not completed" condition does not stop this active write; only the write order does
      const failed = handlers.failed(job, new Error('webhook refused'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseActive?.();
      await Promise.all([active, failed]);

      expect(rowById(rowId)).toMatchObject({ status: 'failed', errorMessage: 'webhook refused' });
    });

    it('an active or stuck write that comes after completed leaves the row completed', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockResolvedValue({ id: '11' });
      const rowId = await notify(service);
      const job = { id: '11', name: 'send_notification', data: { jobId: rowId } };

      await handlers.completed(job, { sent: true });
      await handlers.active(job, Promise.resolve());
      await handlers.stalled(job);

      expect(rowById(rowId).status).toBe('completed');
    });

    it('a retried job: failed, then active again for the next attempt, reads active', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockResolvedValue({ id: '12' });
      const rowId = await notify(service);
      const job = { id: '12', name: 'send_notification', data: { jobId: rowId } };

      await handlers.active(job, Promise.resolve());
      await handlers.failed(job, new Error('timeout'));
      expect(rowById(rowId).status).toBe('failed');
      await handlers.active(job, Promise.resolve());

      expect(rowById(rowId).status).toBe('active');
    });
  });

  describe('rows found by Bull id, as before', () => {
    it('a duplicate add with a fixed Bull id: the events update both rows', async () => {
      const { service, handlers } = await startService();
      queueMock.add.mockImplementation(async () => ({ id: 'search-req-1' }));
      const book = { id: 'ab-1', title: 'Title', author: 'Author' };
      const first = await service.addSearchJob('req-1', book, { jobId: 'search-req-1' });
      const second = await service.addSearchJob('req-1', book, { jobId: 'search-req-1' });
      // Bull kept the first job, so its events carry the first row's id
      const job = { id: 'search-req-1', name: 'search_indexers', data: { requestId: 'req-1', jobId: first } };

      await handlers.active(job, Promise.resolve());
      expect([rowById(first).status, rowById(second).status]).toEqual(['active', 'active']);
      await handlers.completed(job, { found: 0 });

      expect([rowById(first).status, rowById(second).status]).toEqual(['completed', 'completed']);
    });

    it('a timer-started job (no row id in its data) is updated by its Bull id', async () => {
      const { handlers } = await startService();
      rows.push({ id: 'row-timer', bullJobId: 'repeat:abc:1', status: 'pending' });
      rows.push({ id: 'row-other', bullJobId: 'repeat:abc:2', status: 'pending' });

      await handlers.completed({ id: 'repeat:abc:1', name: 'audible_refresh', data: { scheduledJobId: 'sched-1' } }, { ok: true });

      expect(rowById('row-timer').status).toBe('completed');
      expect(rowById('row-other').status).toBe('pending');
    });

    it('a row pointed at another Bull id (an import forwarded to the import queue) is left alone', async () => {
      const { handlers } = await startService();
      rows.push({ id: 'row-f', bullJobId: 'organize-row-f', status: 'pending' });

      // The legacy main-queue job that forwarded the import completes
      await handlers.completed({ id: '55', name: 'organize_files', data: { requestId: 'req-1', jobId: 'row-f' } }, { forwardedTo: 'organize-row-f' });

      expect(rowById('row-f').status).toBe('pending');
    });
  });
});

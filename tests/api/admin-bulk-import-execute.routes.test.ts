/**
 * Component: Admin Bulk Import Execute API Route Tests (request size limit)
 * Documentation: documentation/backend/validation.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const fsMock = vi.hoisted(() => ({
  stat: vi.fn(),
  readdir: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: any, handler: any) => {
    req.user = { id: 'admin-1', role: 'admin' };
    return handler(req);
  },
  requireAdmin: (_req: any, handler: any) => handler(),
}));

const jobQueueMock = vi.hoisted(() => ({ addOrganizeJob: vi.fn(), hasQueuedImport: vi.fn(async () => false) }));

vi.mock('@/lib/services/job-queue.service', () => ({
  getJobQueueService: () => jobQueueMock,
}));

vi.mock('@/lib/integrations/audible.service', () => ({
  getAudibleService: () => ({ getAudiobookDetails: vi.fn() }),
}));

vi.mock('fs/promises', () => fsMock);

/** About 2 MB: 1,000 books with 60 file names each. */
function largeImportBody(): string {
  const imports = Array.from({ length: 1000 }, (_, book) => ({
    folderPath: `/outside/Author ${book}/Book Title Number ${book}`,
    asin: `B0${String(book).padStart(8, '0')}`,
    audioFiles: Array.from({ length: 60 }, (_, track) => `Book Title Number ${book} - Part ${track}.mp3`),
  }));
  return JSON.stringify({ imports });
}

function post(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost/api/admin/bulk-import/execute', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Admin bulk-import execute route: request size limit (32 MB)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.configuration.findUnique.mockResolvedValue(null);
    fsMock.stat.mockRejectedValue(new Error('ENOENT'));
  });

  // Guard (passes on main too): a large selection stays within the bulk import limit
  it('accepts a ~2 MB import list', async () => {
    const body = largeImportBody();
    expect(body.length).toBeGreaterThan(2 * 1024 * 1024);
    const { POST } = await import('@/app/api/admin/bulk-import/execute/route');

    const response = await POST(post(body));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.summary.total).toBe(1000);
  });

  it('returns 413 when the Content-Length is over 32 MB', async () => {
    const { POST } = await import('@/app/api/admin/bulk-import/execute/route');

    const response = await POST(post('{}', { 'content-length': String(33 * 1024 * 1024) }));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'PayloadTooLarge', message: 'Request body is larger than 32 MB' });
    expect(prismaMock.configuration.findUnique).not.toHaveBeenCalled();
  });

  it('recycles a failed request in place and resets its automatic re-request count (#409)', async () => {
    prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
      (where.key === 'download_dir' ? { key: 'download_dir', value: '/downloads' } : null));
    fsMock.stat.mockResolvedValue({ isDirectory: () => true });
    prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'ab-1', audibleAsin: 'B000000409' });
    prismaMock.request.findFirst.mockResolvedValue({ id: 'req-old', status: 'failed', autoRerequestCount: 4 });
    prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.plexLibrary.findMany.mockResolvedValue([]); // not in the library
    prismaMock.request.findMany.mockResolvedValue([]); // no active request
    const { POST } = await import('@/app/api/admin/bulk-import/execute/route');

    const response = await POST(post(JSON.stringify({
      imports: [{ folderPath: '/downloads/Author/Book', asin: 'B000000409', audioFiles: ['Book.m4b'] }],
    })));

    expect(response.status).toBe(200);
    expect((await response.json()).results[0]).toMatchObject({ success: true, requestId: 'req-old' });
    expect(prismaMock.request.create).not.toHaveBeenCalled();
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith({
      where: { id: 'req-old', status: 'failed', accessRequest: false },
      data: expect.objectContaining({ status: 'processing', autoRerequestCount: 0 }),
    });
  });

  // #629: two imports run at a time, so a batch queues below a user's own import (priority 8)
  it('bulk import queues each book at priority 9', async () => {
    prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
      (where.key === 'download_dir' ? { key: 'download_dir', value: '/downloads' } : null));
    fsMock.stat.mockResolvedValue({ isDirectory: () => true });
    prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'ab-1', audibleAsin: 'B000000629' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({ id: 'req-old', status: 'failed', userId: 'admin-1' }) // recycled in place
      .mockResolvedValueOnce(null); // a new request
    prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.request.create.mockResolvedValue({ id: 'req-new' });
    prismaMock.plexLibrary.findMany.mockResolvedValue([]);
    prismaMock.request.findMany.mockResolvedValue([]);
    const { POST } = await import('@/app/api/admin/bulk-import/execute/route');

    const response = await POST(post(JSON.stringify({
      imports: [
        { folderPath: '/downloads/Author/Book One', asin: 'B000000629', audioFiles: ['One.m4b'] },
        { folderPath: '/downloads/Author/Book Two', asin: 'B000000630', audioFiles: ['Two.m4b'] },
      ],
    })));

    expect(response.status).toBe(200);
    expect((await response.json()).summary).toMatchObject({ succeeded: 2, failed: 0 });
    expect(jobQueueMock.addOrganizeJob.mock.calls.map(([requestId]) => requestId)).toEqual(['req-old', 'req-new']);
    for (const args of jobQueueMock.addOrganizeJob.mock.calls) {
      expect(args[7]).toEqual({ priority: 9 });
    }
  });

  // #629: a failed import's Bull retry can wait behind the cap of two; recycling the request would queue a second import beside it
  it.each([
    ['its import is queued or running', () => jobQueueMock.hasQueuedImport.mockResolvedValueOnce(true), 'An import for this book is already queued or running'],
    ['the check fails', () => jobQueueMock.hasQueuedImport.mockRejectedValueOnce(new Error('Redis connection lost')), 'Could not check whether an import for this book is already queued; try again'],
  ])('does not recycle a failed request when %s: an error for that book, nothing written or queued', async (_label, arrange, error) => {
    prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
      (where.key === 'download_dir' ? { key: 'download_dir', value: '/downloads' } : null));
    fsMock.stat.mockResolvedValue({ isDirectory: () => true });
    prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'ab-1', audibleAsin: 'B000000629' });
    prismaMock.request.findFirst.mockResolvedValue({ id: 'req-old', status: 'failed', userId: 'admin-1' });
    prismaMock.plexLibrary.findMany.mockResolvedValue([]);
    prismaMock.request.findMany.mockResolvedValue([]);
    arrange();
    const { POST } = await import('@/app/api/admin/bulk-import/execute/route');

    const response = await POST(post(JSON.stringify({
      imports: [{ folderPath: '/downloads/Author/Book', asin: 'B000000629', audioFiles: ['Book.m4b'] }],
    })));

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.results[0]).toEqual({ folderPath: '/downloads/Author/Book', asin: 'B000000629', success: false, error });
    expect(payload.summary).toMatchObject({ succeeded: 0, failed: 1 });
    expect(jobQueueMock.hasQueuedImport).toHaveBeenCalledWith('req-old');
    expect(prismaMock.request.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.request.create).not.toHaveBeenCalled();
    expect(jobQueueMock.addOrganizeJob).not.toHaveBeenCalled();
  });
});

/**
 * Component: Admin Requests API Route Tests
 * Documentation: documentation/testing.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { createPrismaMock } from '../helpers/prisma';

let authRequest: any;

const prismaMock = createPrismaMock();
const requireAuthMock = vi.hoisted(() => vi.fn());
const requireAdminMock = vi.hoisted(() => vi.fn());
const deleteRequestMock = vi.hoisted(() => vi.fn());
const jobQueueMock = vi.hoisted(() => ({
  addDownloadJob: vi.fn(),
  addSearchJob: vi.fn(),
  addNotificationJob: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: requireAuthMock,
  requireAdmin: requireAdminMock,
}));

vi.mock('@/lib/services/request-delete.service', () => ({
  deleteRequest: deleteRequestMock,
}));

vi.mock('@/lib/services/job-queue.service', () => ({
  getJobQueueService: () => jobQueueMock,
}));


// Prowlarr connection used by the download-URL guard and key stripping
vi.mock('@/lib/integrations/prowlarr-connection', () => ({
  getProwlarrConnection: async () => ({
    baseUrl: 'http://prowlarr:9696',
    apiKey: 'test-prowlarr-key',
    base: { origin: 'http://prowlarr:9696', protocol: 'http:', hostname: 'prowlarr', host: 'prowlarr:9696', port: '9696', defaultPort: false, userinfo: '', basePath: '' },
  }),
}));

/** A DELETE /api/admin/requests/:id request; the route reads only its query (keepLibrary). */
const deleteCall = (query = '') =>
  ({ nextUrl: new URL(`http://localhost/api/admin/requests/req-1${query}`) }) as unknown as NextRequest;

/** A GET /api/admin/requests request; the route only reads its url. */
const listRequest = (query: string) =>
  ({ url: `http://localhost/api/admin/requests${query}` }) as unknown as NextRequest;

describe('Admin requests routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authRequest = { user: { id: 'admin-1', role: 'admin' } };
    requireAuthMock.mockImplementation((_req: any, handler: any) => handler(authRequest));
    requireAdminMock.mockImplementation((_req: any, handler: any) => handler());
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
  });

  it('returns recent requests (legacy endpoint)', async () => {
    prismaMock.request.findMany.mockResolvedValueOnce([
      {
        id: 'req-1',
        status: 'pending',
        createdAt: new Date(),
        completedAt: null,
        errorMessage: null,
        audiobook: { title: 'Title', author: 'Author' },
        user: { plexUsername: 'user' },
        downloadHistory: [{ torrentUrl: 'http://torrent' }],
      },
    ]);

    const { GET } = await import('@/app/api/admin/requests/recent/route');
    const response = await GET({} as any);
    const payload = await response.json();

    expect(payload.requests).toHaveLength(1);
    expect(payload.requests[0].requestId).toBe('req-1');
    expect(payload.requests[0].torrentUrl).toBeUndefined();
  });

  it('returns paginated requests with default params', async () => {
    prismaMock.request.count.mockResolvedValueOnce(1);
    prismaMock.request.findMany.mockResolvedValueOnce([
      {
        id: 'req-1',
        status: 'processing',
        progress: 42,
        createdAt: new Date(),
        completedAt: null,
        errorMessage: null,
        audiobook: { id: 'ab-1', title: 'Title', author: 'Author' },
        user: { id: 'u-1', plexUsername: 'user' },
        downloadHistory: [{ torrentUrl: 'http://torrent' }],
      },
    ]);

    const mockRequest = {
      url: 'http://localhost/api/admin/requests',
    };

    const { GET } = await import('@/app/api/admin/requests/route');
    const response = await GET(mockRequest as any);
    const payload = await response.json();

    expect(payload.requests).toHaveLength(1);
    expect(payload.total).toBe(1);
    expect(payload.page).toBe(1);
    expect(payload.pageSize).toBe(25);
    expect(payload.totalPages).toBe(1);
    expect(payload.requests[0].userId).toBe('u-1');
    // The row's phase line reads it (#216)
    expect(payload.requests[0].progress).toBe(42);
  });

  it('each row carries explicit (#542): true only when the request is marked', async () => {
    const base = { status: 'available', createdAt: new Date(), completedAt: null, errorMessage: null, audiobook: { id: 'ab-1', title: 'T', author: 'A' }, user: { id: 'u-1', plexUsername: 'user' }, downloadHistory: [] };
    prismaMock.request.count.mockResolvedValueOnce(3);
    prismaMock.request.findMany.mockResolvedValueOnce([{ ...base, id: 'r1', explicit: true }, { ...base, id: 'r2', explicit: false }, { ...base, id: 'r3' }]);

    const { GET } = await import('@/app/api/admin/requests/route');
    const payload = await (await GET({ url: 'http://localhost/api/admin/requests' } as never)).json();

    expect(payload.requests.map((r: { explicit: unknown }) => r.explicit)).toEqual([true, false, false]);
  });

  it('filters requests by status', async () => {
    prismaMock.request.count.mockResolvedValueOnce(1);
    prismaMock.request.findMany.mockResolvedValueOnce([
      {
        id: 'req-1',
        status: 'failed',
        createdAt: new Date(),
        completedAt: null,
        errorMessage: 'Search failed',
        audiobook: { id: 'ab-1', title: 'Title', author: 'Author' },
        user: { id: 'u-1', plexUsername: 'user' },
        downloadHistory: [],
      },
    ]);

    const mockRequest = {
      url: 'http://localhost/api/admin/requests?status=failed',
    };

    const { GET } = await import('@/app/api/admin/requests/route');
    const response = await GET(mockRequest as any);
    const payload = await response.json();

    expect(payload.requests).toHaveLength(1);
    expect(payload.requests[0].status).toBe('failed');
    expect(prismaMock.request.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'failed',
        }),
      })
    );
  });

  it.each(['audiobook', 'ebook'])('filters requests by type %s', async (type) => {
    prismaMock.request.count.mockResolvedValueOnce(0);
    prismaMock.request.findMany.mockResolvedValueOnce([]);

    const { GET } = await import('@/app/api/admin/requests/route');
    await GET(listRequest(`?type=${type}`));

    expect(prismaMock.request.findMany.mock.calls[0][0].where).toEqual({ deletedAt: null, type });
    expect(prismaMock.request.count.mock.calls[0][0].where).toEqual({ deletedAt: null, type });
  });

  it.each(['all', 'podcast', 'ebook&userId=x', ''])('applies no type filter for type=%j', async (type) => {
    prismaMock.request.count.mockResolvedValueOnce(0);
    prismaMock.request.findMany.mockResolvedValueOnce([]);

    const { GET } = await import('@/app/api/admin/requests/route');
    await GET(listRequest(`?type=${encodeURIComponent(type)}`));

    expect(prismaMock.request.findMany.mock.calls[0][0].where).toEqual({ deletedAt: null });
    expect(prismaMock.request.count.mock.calls[0][0].where).toEqual({ deletedAt: null });
  });

  it('combines the type filter with status and user filters', async () => {
    prismaMock.request.count.mockResolvedValueOnce(0);
    prismaMock.request.findMany.mockResolvedValueOnce([]);

    const { GET } = await import('@/app/api/admin/requests/route');
    await GET(listRequest('?status=failed&type=ebook&userId=user-123'));

    expect(prismaMock.request.findMany.mock.calls[0][0].where).toEqual({
      deletedAt: null,
      status: 'failed',
      type: 'ebook',
      userId: 'user-123',
    });
  });

  it('filters requests by userId', async () => {
    prismaMock.request.count.mockResolvedValueOnce(1);
    prismaMock.request.findMany.mockResolvedValueOnce([
      {
        id: 'req-1',
        status: 'pending',
        createdAt: new Date(),
        completedAt: null,
        errorMessage: null,
        audiobook: { id: 'ab-1', title: 'Title', author: 'Author' },
        user: { id: 'user-123', plexUsername: 'specificuser' },
        downloadHistory: [],
      },
    ]);

    const mockRequest = {
      url: 'http://localhost/api/admin/requests?userId=user-123',
    };

    const { GET } = await import('@/app/api/admin/requests/route');
    const response = await GET(mockRequest as any);
    const payload = await response.json();

    expect(payload.requests).toHaveLength(1);
    expect(prismaMock.request.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'user-123',
        }),
      })
    );
  });

  it('searches requests by title/author', async () => {
    prismaMock.request.count.mockResolvedValueOnce(1);
    prismaMock.request.findMany.mockResolvedValueOnce([
      {
        id: 'req-1',
        status: 'pending',
        createdAt: new Date(),
        completedAt: null,
        errorMessage: null,
        audiobook: { id: 'ab-1', title: 'Harry Potter', author: 'J.K. Rowling' },
        user: { id: 'u-1', plexUsername: 'user' },
        downloadHistory: [],
      },
    ]);

    const mockRequest = {
      url: 'http://localhost/api/admin/requests?search=Harry',
    };

    const { GET } = await import('@/app/api/admin/requests/route');
    const response = await GET(mockRequest as any);
    const payload = await response.json();

    expect(payload.requests).toHaveLength(1);
    expect(payload.requests[0].title).toBe('Harry Potter');
  });

  it('paginates requests correctly', async () => {
    prismaMock.request.count.mockResolvedValueOnce(100);
    prismaMock.request.findMany.mockResolvedValueOnce([]);

    const mockRequest = {
      url: 'http://localhost/api/admin/requests?page=3&pageSize=10',
    };

    const { GET } = await import('@/app/api/admin/requests/route');
    const response = await GET(mockRequest as any);
    const payload = await response.json();

    expect(payload.page).toBe(3);
    expect(payload.pageSize).toBe(10);
    expect(payload.totalPages).toBe(10);
    expect(prismaMock.request.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 20, // (page - 1) * pageSize = 2 * 10
        take: 10,
      })
    );
  });

  it('falls back to page 1 for a non-numeric page instead of a NaN skip', async () => {
    prismaMock.request.count.mockResolvedValueOnce(0);
    prismaMock.request.findMany.mockResolvedValueOnce([]);

    const { GET } = await import('@/app/api/admin/requests/route');
    const response = await GET(listRequest('?page=abc'));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.page).toBe(1);
    expect(prismaMock.request.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0 }));
  });

  it('sorts requests by different fields', async () => {
    prismaMock.request.count.mockResolvedValueOnce(1);
    prismaMock.request.findMany.mockResolvedValueOnce([]);

    const mockRequest = {
      url: 'http://localhost/api/admin/requests?sortBy=title&sortOrder=asc',
    };

    const { GET } = await import('@/app/api/admin/requests/route');
    await GET(mockRequest as any);

    expect(prismaMock.request.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { audiobook: { title: 'asc' } },
      })
    );
  });

  it('soft deletes a request via delete service', async () => {
    deleteRequestMock.mockResolvedValueOnce({
      success: true,
      message: 'Deleted',
      filesDeleted: 1,
      torrentsRemoved: 0,
      torrentsKeptSeeding: 0,
      torrentsKeptUnlimited: 0,
    });

    const { DELETE } = await import('@/app/api/admin/requests/[id]/route');
    const response = await DELETE(deleteCall(), { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(deleteRequestMock).toHaveBeenCalledWith('req-1', 'admin-1');
  });

  it('returns why the files were kept', async () => {
    deleteRequestMock.mockResolvedValueOnce({
      success: true,
      message: 'Request deleted; files kept: folder contents changed since import',
      filesDeleted: false,
      torrentsRemoved: 0,
      torrentsKeptSeeding: 0,
      torrentsKeptUnlimited: 0,
      filesKeptReason: 'folder contents changed since import',
    });

    const { DELETE } = await import('@/app/api/admin/requests/[id]/route');
    const response = await DELETE(deleteCall(), { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.details).toMatchObject({ filesDeleted: false, filesKeptReason: 'folder contents changed since import' });
  });

  it('returns what the book folder still holds when it stays (#526)', async () => {
    const folderKept = { folder: '/media/Author/Book', files: [{ name: 'Book.epub', why: 'ebook of another request' }], more: 0 };
    deleteRequestMock.mockResolvedValueOnce({
      success: true,
      message: 'Request deleted; the book folder stays because it still holds: Book.epub (ebook of another request)',
      filesDeleted: true,
      torrentsRemoved: 0,
      torrentsKeptSeeding: 0,
      torrentsKeptUnlimited: 0,
      folderKept,
    });

    const { DELETE } = await import('@/app/api/admin/requests/[id]/route');
    const response = await DELETE(deleteCall(), { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(payload.message).toBe('Request deleted; the book folder stays because it still holds: Book.epub (ebook of another request)');
    expect(payload.details).toMatchObject({ filesDeleted: true, folderKept });
    expect(payload.details.filesKeptReason).toBeUndefined();
  });

  it('returns 401 when admin user is missing', async () => {
    authRequest.user = null;

    const { DELETE } = await import('@/app/api/admin/requests/[id]/route');
    const response = await DELETE(deleteCall(), { params: Promise.resolve({ id: 'req-2' }) });
    const payload = await response.json();

    expect(response.status).toBe(401);
    expect(payload.error).toBe('Unauthorized');
  });

  it('returns 404 when delete service reports missing request', async () => {
    deleteRequestMock.mockResolvedValueOnce({
      success: false,
      error: 'NotFound',
      message: 'Missing',
    });

    const { DELETE } = await import('@/app/api/admin/requests/[id]/route');
    const response = await DELETE(deleteCall(), { params: Promise.resolve({ id: 'req-3' }) });
    const payload = await response.json();

    expect(response.status).toBe(404);
    expect(payload.error).toBe('NotFound');
  });

  it('returns 500 when delete service fails', async () => {
    deleteRequestMock.mockResolvedValueOnce({
      success: false,
      error: 'DeleteFailed',
      message: 'boom',
    });

    const { DELETE } = await import('@/app/api/admin/requests/[id]/route');
    const response = await DELETE(deleteCall(), { params: Promise.resolve({ id: 'req-4' }) });
    const payload = await response.json();

    expect(response.status).toBe(500);
    expect(payload.error).toBe('DeleteFailed');
  });

  it('returns pending approval requests', async () => {
    prismaMock.request.findMany.mockResolvedValueOnce([{ id: 'req-10', status: 'awaiting_approval' }]);

    const { GET } = await import('@/app/api/admin/requests/pending-approval/route');
    const response = await GET({} as any);
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(payload.count).toBe(1);
  });

  it('returns 500 when pending approval fetch fails', async () => {
    prismaMock.request.findMany.mockRejectedValueOnce(new Error('fetch failed'));

    const { GET } = await import('@/app/api/admin/requests/pending-approval/route');
    const response = await GET({} as any);
    const payload = await response.json();

    expect(response.status).toBe(500);
    expect(payload.error).toBe('FetchError');
  });

  it('returns 401 when approving without a user', async () => {
    authRequest.user = null;
    const request = { json: vi.fn().mockResolvedValue({ action: 'approve' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(response.status).toBe(401);
    expect(payload.error).toBe('Unauthorized');
  });

  it('returns validation error for invalid approval action', async () => {
    const request = { json: vi.fn().mockResolvedValue({ action: 'maybe' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ValidationError');
  });

  it('returns 404 when approving a missing request', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce(null);
    const request = { json: vi.fn().mockResolvedValue({ action: 'approve' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'missing' }) });
    const payload = await response.json();

    expect(response.status).toBe(404);
    expect(payload.error).toBe('NotFound');
  });

  it('returns 400 when request is not awaiting approval', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-2',
      status: 'pending',
      audiobook: { id: 'ab-1', title: 'Title', author: 'Author' },
      user: { id: 'u1', plexUsername: 'user' },
    });
    const request = { json: vi.fn().mockResolvedValue({ action: 'approve' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'req-2' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('InvalidStatus');
  });

  it('approves request with a selected torrent and triggers download', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-3',
      status: 'awaiting_approval',
      selectedTorrent: { title: 'Torrent', downloadUrl: 'http://prowlarr:9696/1/download' },
      audiobook: { id: 'ab-3', title: 'Title', author: 'Author' },
      user: { id: 'u3', plexUsername: 'user3' },
      userId: 'u3',
    });
    prismaMock.request.updateMany.mockResolvedValueOnce({ count: 1 }); // the approval claim
    prismaMock.request.findUnique.mockResolvedValueOnce({
      id: 'req-3',
      status: 'downloading',
      audiobook: { id: 'ab-3', title: 'Title', author: 'Author' },
      user: { id: 'u3', plexUsername: 'user3' },
      userId: 'u3',
    });
    const request = { json: vi.fn().mockResolvedValue({ action: 'approve' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'req-3' }) });
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(jobQueueMock.addDownloadJob).toHaveBeenCalled();
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalled();
  });

  it('approves request without a selected torrent and triggers search', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-4',
      status: 'awaiting_approval',
      selectedTorrent: null,
      audiobook: { id: 'ab-4', title: 'Title', author: 'Author', audibleAsin: 'ASIN4' },
      user: { id: 'u4', plexUsername: 'user4' },
      userId: 'u4',
    });
    prismaMock.request.updateMany.mockResolvedValueOnce({ count: 1 }); // the approval claim
    prismaMock.request.findUnique.mockResolvedValueOnce({
      id: 'req-4',
      status: 'pending',
      audiobook: { id: 'ab-4', title: 'Title', author: 'Author', audibleAsin: 'ASIN4' },
      user: { id: 'u4', plexUsername: 'user4' },
      userId: 'u4',
    });
    const request = { json: vi.fn().mockResolvedValue({ action: 'approve' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'req-4' }) });
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(jobQueueMock.addSearchJob).toHaveBeenCalled();
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalled();
  });

  it('denies request without triggering jobs', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-5',
      status: 'awaiting_approval',
      selectedTorrent: null,
      audiobook: { id: 'ab-5', title: 'Title', author: 'Author' },
      user: { id: 'u5', plexUsername: 'user5' },
      userId: 'u5',
    });
    prismaMock.request.updateMany.mockResolvedValueOnce({ count: 1 }); // the approval claim
    prismaMock.request.findUnique.mockResolvedValueOnce({
      id: 'req-5',
      status: 'denied',
      audiobook: { id: 'ab-5', title: 'Title', author: 'Author' },
      user: { id: 'u5', plexUsername: 'user5' },
      userId: 'u5',
    });
    const request = { json: vi.fn().mockResolvedValue({ action: 'deny' }) };

    const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
    const response = await POST(request as any, { params: Promise.resolve({ id: 'req-5' }) });
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
    expect(jobQueueMock.addDownloadJob).not.toHaveBeenCalled();
  });
});



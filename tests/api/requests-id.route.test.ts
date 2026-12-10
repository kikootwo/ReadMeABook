/**
 * Component: Request By ID API Route Tests
 * Documentation: documentation/testing.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { createPrismaMock } from '../helpers/prisma';

let authRequest: any;

const prismaMock = createPrismaMock();
const jobQueueMock = vi.hoisted(() => ({ addSearchJob: vi.fn(), addOrganizeJob: vi.fn(), addNotificationJob: vi.fn().mockResolvedValue(undefined), hasQueuedImport: vi.fn(async () => false) }));
const requireAuthMock = vi.hoisted(() => vi.fn());
const qbtMock = vi.hoisted(() => ({ getTorrent: vi.fn() }));
const sabnzbdMock = vi.hoisted(() => ({ getNZB: vi.fn() }));
const downloadClientManagerMock = vi.hoisted(() => ({
  getClientServiceForProtocol: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

vi.mock('@/lib/services/job-queue.service', () => ({
  getJobQueueService: () => jobQueueMock,
}));

vi.mock('@/lib/integrations/qbittorrent.service', () => ({
  getQBittorrentService: async () => qbtMock,
}));

vi.mock('@/lib/integrations/sabnzbd.service', () => ({
  getSABnzbdService: async () => sabnzbdMock,
}));

vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => downloadClientManagerMock,
}));

vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({}),
}));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: requireAuthMock,
}));


// Prowlarr connection used by the download-URL guard and key stripping
vi.mock('@/lib/integrations/prowlarr-connection', () => ({
  getProwlarrConnection: async () => ({
    baseUrl: 'http://prowlarr:9696',
    apiKey: 'test-prowlarr-key',
    base: { origin: 'http://prowlarr:9696', protocol: 'http:', hostname: 'prowlarr', host: 'prowlarr:9696', port: '9696', defaultPort: false, userinfo: '', basePath: '' },
  }),
}));

describe('Request by ID API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authRequest = {
      user: { id: 'user-1', role: 'user' },
      nextUrl: new URL('http://localhost/api/requests/req-1'),
      json: vi.fn(),
    };
    requireAuthMock.mockImplementation((_req: any, handler: any) => handler(authRequest));
    downloadClientManagerMock.getClientServiceForProtocol.mockReset();
  });

  it('returns 403 when user is not authorized to view the request', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-1',
      userId: 'user-2',
    });

    const { GET } = await import('@/app/api/requests/[id]/route');
    const response = await GET({} as any, { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error).toBe('Forbidden');
  });

  it('returns request details for the owner', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-1',
      userId: 'user-1',
      audiobook: { id: 'ab-1' },
    });

    const { GET } = await import('@/app/api/requests/[id]/route');
    const response = await GET({} as any, { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(payload.request.id).toBe('req-1');
  });

  it('returns 404 when request does not exist', async () => {
    prismaMock.request.findFirst.mockResolvedValueOnce(null);

    const { GET } = await import('@/app/api/requests/[id]/route');
    const response = await GET({} as any, { params: Promise.resolve({ id: 'missing' }) });
    const payload = await response.json();

    expect(response.status).toBe(404);
    expect(payload.error).toBe('NotFound');
  });

  it('returns 401 when user is missing', async () => {
    authRequest.user = null;

    const { GET } = await import('@/app/api/requests/[id]/route');
    const response = await GET({} as any, { params: Promise.resolve({ id: 'req-1' }) });
    const payload = await response.json();

    expect(response.status).toBe(401);
    expect(payload.error).toBe('Unauthorized');
  });

  it('cancels a request', async () => {
    authRequest.json.mockResolvedValue({ action: 'cancel' });
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-2',
      userId: 'user-1',
      status: 'pending',
      user: { plexUsername: 'testuser' },
      audiobookId: 'ab-1',
      type: 'audiobook',
      audiobook: { id: 'ab-1', title: 'Test Book', author: 'Test Author' },
    });
    // The conditional flip wrote the row; the request has no download yet
    prismaMock.request.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.downloadHistory.findFirst.mockResolvedValueOnce(null);

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-2' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.request.status).toBe('cancelled');
    expect(payload.download).toBe('none');
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'req-2', deletedAt: null, status: 'pending' },
      data: expect.objectContaining({ status: 'cancelled', cancelledAt: expect.any(Date) }),
    }));
    expect(prismaMock.request.update).not.toHaveBeenCalled();
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalledWith(
      'request_cancelled',
      'req-2',
      'Test Book',
      'Test Author',
      'testuser'
    );
  });

  it('cancels an awaiting_approval request and clears selectedTorrent', async () => {
    authRequest.json.mockResolvedValue({ action: 'cancel' });
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-ap',
      userId: 'user-1',
      status: 'awaiting_approval',
      user: { plexUsername: 'testuser' },
      audiobookId: 'ab-ap',
      type: 'audiobook',
      audiobook: { id: 'ab-ap', title: 'Approval Book', author: 'Some Author' },
    });
    prismaMock.request.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.downloadHistory.findFirst.mockResolvedValueOnce(null);

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-ap' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.request.status).toBe('cancelled');
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ selectedTorrent: Prisma.DbNull }),
      })
    );
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalledWith(
      'request_cancelled',
      'req-ap',
      'Approval Book',
      'Some Author',
      'testuser'
    );
  });

  it('returns 400 when cancelling a request in a non-cancellable status', async () => {
    authRequest.json.mockResolvedValue({ action: 'cancel' });
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-2',
      userId: 'user-1',
      status: 'available',
      user: { plexUsername: 'testuser' },
      audiobook: { id: 'ab-1', title: 'Test Book', author: 'Test Author' },
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-2' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ValidationError');
  });

  it('returns 400 for invalid actions', async () => {
    authRequest.json.mockResolvedValue({ action: 'unknown' });
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-2',
      userId: 'user-1',
      status: 'pending',
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-2' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ValidationError');
  });

  it('rejects retry when status is not retryable', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst.mockResolvedValueOnce({
      id: 'req-4',
      userId: 'user-1',
      status: 'available',
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-4' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ValidationError');
  });

  it('retries a failed request by enqueuing a search job', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({
        id: 'req-3',
        userId: 'user-1',
        status: 'failed',
      })
      .mockResolvedValueOnce({
        id: 'req-3',
        userId: 'user-1',
        audiobook: {
          id: 'ab-2',
          title: 'Title',
          author: 'Author',
          audibleAsin: 'ASIN-2',
        },
      });
    prismaMock.request.update.mockResolvedValueOnce({
      id: 'req-3',
      status: 'pending',
      audiobook: { id: 'ab-2' },
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-3' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(jobQueueMock.addSearchJob).toHaveBeenCalledWith('req-3', {
      id: 'ab-2',
      title: 'Title',
      author: 'Author',
      asin: 'ASIN-2',
    });
  });

  it.each([
    ['an owner', { id: 'user-1', role: 'user' }, undefined],
    ['an admin', { id: 'admin-1', role: 'admin' }, { downloadUrl: 'http://prowlarr:9696/1/download?link=abc' }],
  ])('a retry answers %s with the stored pick as the GET does', async (_label, user, expectedPick) => {
    authRequest.user = user;
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({ id: 'req-3', userId: 'user-1', status: 'failed' })
      .mockResolvedValueOnce({ id: 'req-3', userId: 'user-1', audiobook: { id: 'ab-2', title: 'Title', author: 'Author' } });
    prismaMock.request.update.mockResolvedValueOnce({
      id: 'req-3', status: 'pending', audiobook: { id: 'ab-2' },
      selectedTorrent: { downloadUrl: 'http://prowlarr:9696/1/download?apikey=test-prowlarr-key&link=abc' },
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const payload = await (await PATCH({} as never, { params: Promise.resolve({ id: 'req-3' }) })).json();

    expect(payload.success).toBe(true);
    expect(JSON.stringify(payload)).not.toContain('test-prowlarr-key');
    expect(payload.request.selectedTorrent).toEqual(expectedPick);
  });

  it('retries an import via qBittorrent download history', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({
        id: 'req-5',
        userId: 'user-1',
        status: 'warn',
      })
      .mockResolvedValueOnce({
        id: 'req-5',
        userId: 'user-1',
        audiobook: { id: 'ab-5' },
        downloadHistory: [{ id: 'dh-q', torrentHash: 'hash-1', selected: true, downloadClient: 'qbittorrent' }],
      });
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue({
      clientType: 'qbittorrent',
      getDownload: vi.fn().mockResolvedValue({
        downloadPath: '/downloads/Book',
      }),
    });
    prismaMock.request.update.mockResolvedValueOnce({
      id: 'req-5',
      status: 'processing',
      audiobook: { id: 'ab-5' },
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-5' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(jobQueueMock.addOrganizeJob).toHaveBeenCalledWith('req-5', 'ab-5', '/downloads/Book', undefined, undefined, undefined, 'dh-q');
  });

  it('retries an import via SABnzbd download history', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({
        id: 'req-6',
        userId: 'user-1',
        status: 'awaiting_import',
      })
      .mockResolvedValueOnce({
        id: 'req-6',
        userId: 'user-1',
        audiobook: { id: 'ab-6' },
        downloadHistory: [{ id: 'dh-s', nzbId: 'nzb-1', selected: true, downloadClient: 'sabnzbd' }],
      });
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue({
      clientType: 'sabnzbd',
      getDownload: vi.fn().mockResolvedValue({
        downloadPath: '/usenet/book',
      }),
    });
    prismaMock.request.update.mockResolvedValueOnce({
      id: 'req-6',
      status: 'processing',
      audiobook: { id: 'ab-6' },
    });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-6' }) });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(jobQueueMock.addOrganizeJob).toHaveBeenCalledWith('req-6', 'ab-6', '/usenet/book', undefined, undefined, undefined, 'dh-s');
  });

  // #409: a user retry restarts the automatic re-request backoff
  it('a search retry of a failed request resets the automatic re-request count', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({ id: 'req-3', userId: 'user-1', status: 'failed', autoRerequestCount: 4 })
      .mockResolvedValueOnce({ id: 'req-3', userId: 'user-1', audiobook: { id: 'ab-2', title: 'Title', author: 'Author', audibleAsin: 'ASIN-2' } });
    prismaMock.request.update.mockResolvedValueOnce({ id: 'req-3', status: 'pending', audiobook: { id: 'ab-2' } });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as never, { params: Promise.resolve({ id: 'req-3' }) });

    expect(response.status).toBe(200);
    expect(prismaMock.request.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'req-3' },
      data: expect.objectContaining({ status: 'pending', autoRerequestCount: 0 }),
    }));
  });

  it('an import retry of a warn request resets the automatic re-request count', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({ id: 'req-5', userId: 'user-1', status: 'warn', autoRerequestCount: 4 })
      .mockResolvedValueOnce({
        id: 'req-5',
        userId: 'user-1',
        audiobook: { id: 'ab-5' },
        downloadHistory: [{ id: 'dh-q', torrentHash: 'hash-1', selected: true, downloadClient: 'qbittorrent' }],
      });
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue({
      clientType: 'qbittorrent',
      getDownload: vi.fn().mockResolvedValue({ downloadPath: '/downloads/Book' }),
    });
    prismaMock.request.update.mockResolvedValueOnce({ id: 'req-5', status: 'processing', audiobook: { id: 'ab-5' } });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as never, { params: Promise.resolve({ id: 'req-5' }) });

    expect(response.status).toBe(200);
    expect(prismaMock.request.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'req-5' },
      data: expect.objectContaining({ status: 'processing', autoRerequestCount: 0 }),
    }));
  });

  it('returns 400 when download history is missing for import retry', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({
        id: 'req-7',
        userId: 'user-1',
        status: 'warn',
      })
      .mockResolvedValueOnce({
        id: 'req-7',
        userId: 'user-1',
        audiobook: { id: 'ab-7' },
        downloadHistory: [],
      });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-7' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ValidationError');
  });

  it('returns 400 when download client info is missing for import retry', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst
      .mockResolvedValueOnce({
        id: 'req-8',
        userId: 'user-1',
        status: 'warn',
      })
      .mockResolvedValueOnce({
        id: 'req-8',
        userId: 'user-1',
        audiobook: { id: 'ab-8' },
        downloadHistory: [{}],
      });

    const { PATCH } = await import('@/app/api/requests/[id]/route');
    const response = await PATCH({} as any, { params: Promise.resolve({ id: 'req-8' }) });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ValidationError');
  });

  // #629: imports wait behind a cap of two, so a request can sit at warn/awaiting_import with its import queued
  it('Retry answers 409 ImportQueued and queues nothing when an import is queued or running; an access request still gets 409 AccessRequest first', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst.mockResolvedValueOnce({ id: 'req-q', userId: 'user-1', status: 'awaiting_import' });
    jobQueueMock.hasQueuedImport.mockResolvedValueOnce(true);
    const { PATCH } = await import('@/app/api/requests/[id]/route');

    const response = await PATCH({} as never, { params: Promise.resolve({ id: 'req-q' }) });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'ImportQueued', message: 'An import for this request is already queued or running' });
    expect(jobQueueMock.hasQueuedImport).toHaveBeenCalledWith('req-q');
    expect(prismaMock.request.findFirst).toHaveBeenCalledTimes(1); // no download-history read
    expect(jobQueueMock.addOrganizeJob).not.toHaveBeenCalled();
    expect(prismaMock.request.update).not.toHaveBeenCalled();

    // An access request is refused before the check runs
    jobQueueMock.hasQueuedImport.mockClear();
    prismaMock.request.findFirst.mockResolvedValueOnce({ id: 'req-access', userId: 'user-1', status: 'awaiting_import' });
    prismaMock.request.count.mockResolvedValueOnce(1);
    const access = await PATCH({} as never, { params: Promise.resolve({ id: 'req-access' }) });
    expect(access.status).toBe(409);
    expect((await access.json()).error).toBe('AccessRequest');
    expect(jobQueueMock.hasQueuedImport).not.toHaveBeenCalled();
  });

  it('Retry answers 503 and queues nothing when the queued-import check fails', async () => {
    authRequest.json.mockResolvedValue({ action: 'retry' });
    prismaMock.request.findFirst.mockResolvedValueOnce({ id: 'req-e', userId: 'user-1', status: 'warn' });
    jobQueueMock.hasQueuedImport.mockRejectedValueOnce(new Error('Redis connection lost'));
    const { PATCH } = await import('@/app/api/requests/[id]/route');

    const response = await PATCH({} as never, { params: Promise.resolve({ id: 'req-e' }) });

    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe('ImportCheckFailed');
    expect(prismaMock.request.findFirst).toHaveBeenCalledTimes(1);
    expect(jobQueueMock.addOrganizeJob).not.toHaveBeenCalled();
    expect(prismaMock.request.update).not.toHaveBeenCalled();
  });

  it('has no DELETE handler: the raw hard delete is gone (admin delete is /api/admin/requests/:id)', async () => {
    const route = await import('@/app/api/requests/[id]/route');

    expect((route as Record<string, unknown>).DELETE).toBeUndefined();
    expect(prismaMock.request.delete).not.toHaveBeenCalled();
  });
});



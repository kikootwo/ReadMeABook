/**
 * Component: Select-ebook by ASIN: the new ebook request's parent (#624)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * A new ebook request links to a request that owns the book before another user's access
 * request, as the ebook request creator does, so deleting the access request never takes it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { createPrismaMock } from '../helpers/prisma';

const ANNAS = 'https://annas.example';
const MD5 = '0123456789abcdef0123456789abcdef';
const OWNER = { id: 'owner-req', accessRequest: false, customSearchTerms: null };
const ACCESS = { id: 'access-req', accessRequest: true, customSearchTerms: null };

let authRequest: { user: Record<string, string>; json: () => unknown };
const prismaMock = createPrismaMock();
const jobQueueMock = vi.hoisted(() => ({
  addStartDirectDownloadJob: vi.fn(),
  addSearchEbookJob: vi.fn(),
  addNotificationJob: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (req: unknown) => unknown) => handler(authRequest),
}));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({
    getMany: async () => ({}),
    get: async (key: string) => (key === 'ebook_sidecar_base_url' ? ANNAS : null),
    getAudibleRegion: async () => 'us',
  }),
}));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/services/ebook-scraper', () => ({ getSlowDownloadLinks: async () => [`${ANNAS}/slow_download/${MD5}/0/0`] }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: async () => ({ plexGuid: 'plex-1' }) }));
vi.mock('@/lib/integrations/audible.service', () => ({
  getAudibleService: () => ({ getAudiobookDetails: async () => ({ title: 'Title', author: 'Author' }) }),
}));

describe('POST /api/audiobooks/[asin]/select-ebook: the ebook request parent (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authRequest = { user: { id: 'user-1', sub: 'user-1', role: 'user' }, json: vi.fn() };
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-1', role: 'admin', autoApproveRequests: null, plexUsername: 'user' });
    prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'ab-1', title: 'Title', author: 'Author' });
    // Both rows are available for the book; the database returns the access request first unless
    // the lookup asks for requests that are not access requests first
    prismaMock.request.findFirst.mockImplementation(async (args: { where: { type?: string }; orderBy?: unknown }) => {
      if (args.where.type !== 'audiobook') return null; // no ebook request yet
      return JSON.stringify(args.orderBy) === JSON.stringify({ accessRequest: 'asc' }) ? OWNER : ACCESS;
    });
    prismaMock.request.create.mockResolvedValue({ id: 'ebook-1' });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-1' });
  });

  it('links the new ebook request to the request that owns the book, not to another user\'s access request', async () => {
    const request = { json: async () => ({ ebook: { source: 'annas_archive', md5: MD5, title: 'Book', score: 100 } }) };

    const { POST } = await import('@/app/api/audiobooks/[asin]/select-ebook/route');
    const response = await POST(request as unknown as NextRequest, { params: Promise.resolve({ asin: 'B000000001' }) });

    expect(response.status).toBe(200);
    expect(prismaMock.request.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'ebook', parentRequestId: 'owner-req' }) }),
    );
  });
});

/**
 * Component: select-torrent and interactive search refuse access requests (#624)
 * Documentation: documentation/admin-features/request-approval.md
 *
 * An access request asks for a book already in the library: no release may be picked or searched
 * for it in any status, by its owner or by an admin (409 AccessRequest, nothing written or queued).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

let authRequest: { user: { id: string; role: string }; json: ReturnType<typeof vi.fn> };

const prismaMock = createPrismaMock();
const configServiceMock = vi.hoisted(() => ({ get: vi.fn(), getAudibleRegion: vi.fn() }));
const jobQueueMock = vi.hoisted(() => ({ addDownloadJob: vi.fn(), addNotificationJob: vi.fn(() => Promise.resolve()) }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (r: unknown) => unknown) => handler(authRequest),
  requireAdmin: (_req: unknown, handler: () => unknown) => handler(),
}));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => configServiceMock }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/integrations/prowlarr-connection', () => ({
  getProwlarrConnection: async () => ({
    baseUrl: 'http://prowlarr:9696',
    apiKey: 'test-prowlarr-key',
    base: { origin: 'http://prowlarr:9696', protocol: 'http:', hostname: 'prowlarr', host: 'prowlarr:9696', port: '9696', defaultPort: false, userinfo: '', basePath: '' },
  }),
}));
vi.mock('@/lib/middleware/interactive-search-access', () => ({ denyWithoutInteractiveSearchAccess: async () => null }));

const TORRENT = { title: 'Torrent', size: 100, downloadUrl: 'http://prowlarr:9696/1/download' };
const ROW = { id: 'req-1', userId: 'user-1', audiobook: { id: 'ab-1', title: 'Title', author: 'Author', audibleAsin: 'B00ASIN123' } };
const REFUSAL = { error: 'AccessRequest', message: 'This request asks for access to a book already in the library: there is nothing to download.' };

function as(role: 'user' | 'admin') {
  authRequest = { user: { id: role === 'admin' ? 'admin-1' : 'user-1', role }, json: vi.fn().mockResolvedValue({ torrent: TORRENT }) };
  prismaMock.user.findUnique.mockResolvedValue({ id: authRequest.user.id, role, autoApproveRequests: true, plexUsername: 'reader' });
}

async function call(route: 'select-torrent' | 'interactive-search') {
  const { POST } = route === 'select-torrent'
    ? await import('@/app/api/requests/[id]/select-torrent/route')
    : await import('@/app/api/requests/[id]/interactive-search/route');
  const response = await POST({} as never, { params: Promise.resolve({ id: 'req-1' }) });
  return { status: response.status, body: await response.json() };
}

describe('access requests never get a release (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.configuration.findUnique.mockResolvedValue(null);
    configServiceMock.get.mockResolvedValue(null);
    prismaMock.request.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...ROW, ...data }));
  });

  it.each([
    ['owner', 'available', 'user'],
    ['owner', 'cancelled', 'user'],
    ['owner', 'awaiting_approval', 'user'],
    ['admin', 'denied', 'admin'],
    ['admin', 'available', 'admin'],
  ] as const)('%s, %s access request: both routes answer 409 AccessRequest; nothing written or queued', async (_who, status, role) => {
    as(role);
    prismaMock.request.findFirst.mockResolvedValue({ ...ROW, status, accessRequest: true });

    for (const route of ['select-torrent', 'interactive-search'] as const) {
      const res = await call(route);
      expect(res.status).toBe(409);
      expect(res.body).toEqual(REFUSAL);
    }
    expect(prismaMock.request.findFirst).toHaveBeenCalledWith(expect.objectContaining({ omit: { accessRequest: false } }));
    expect(jobQueueMock.addDownloadJob).not.toHaveBeenCalled();
    expect(prismaMock.request.update).not.toHaveBeenCalled();
    expect(configServiceMock.get).not.toHaveBeenCalled();
  });

  it('a normal denied request still accepts an admin pick', async () => {
    as('admin');
    prismaMock.request.findFirst.mockResolvedValue({ ...ROW, status: 'denied', accessRequest: false });
    const res = await call('select-torrent');
    expect(res.status).toBe(200);
    expect(jobQueueMock.addDownloadJob).toHaveBeenCalledTimes(1);
  });
});

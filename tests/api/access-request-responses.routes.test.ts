/**
 * Component: Access request response shapes (#624)
 * Documentation: documentation/features/requester-tags.md
 *
 * `accessRequest` is in a response only when it is true: with tagging off every body is as before
 * (requests list, pending approval, admin requests, create). The 201 for an access request is
 * flagged and carries no stored path, files hash or item id. A name with no tag of its own: 409
 * AccessUnavailable. Approve: `accessGranted` only for a grant.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

let authRequest: { user: { id: string; sub: string; role: string }; url: string; nextUrl: URL; json: ReturnType<typeof vi.fn>; headers: Headers };
const prismaMock = createPrismaMock();
const settings = vi.hoisted(() => ({ backend: 'audiobookshelf', tagging: true }));
const findPlexMatchMock = vi.hoisted(() => vi.fn());
const decideMock = vi.hoisted(() => vi.fn());
const jobQueueMock = vi.hoisted(() => ({ addSearchJob: vi.fn(), addNotificationJob: vi.fn() }));
const tagMap = vi.hoisted(() => ({ tagByUser: new Map<string, string>() }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (r: unknown) => unknown) => handler(authRequest),
  requireAdmin: (_req: unknown, handler: () => unknown) => handler(),
}));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => ({ getAudiobookDetails: async () => null }) }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (key: string) => (key === 'system.backend_mode' ? settings.backend : null), getBackendMode: async () => settings.backend }),
}));
vi.mock('@/lib/services/audiobookshelf/requester-tags', () => ({ isRequesterTaggingOn: async () => settings.tagging }));
vi.mock('@/lib/services/audiobookshelf/requester-tag-users', () => ({ loadRequesterTagMap: async () => tagMap }));
vi.mock('@/lib/services/audiobookshelf/explicit-flag', () => ({ isExplicitMarkOn: async () => false }));
vi.mock('@/lib/services/request-approval-access', () => ({ grantAccessRequest: async () => ({ kind: 'not_in_library' }) }));
vi.mock('@/lib/services/release-gate', () => ({ shouldWaitForRelease: async () => false }));
vi.mock('@/lib/services/works.service', () => ({ getSiblingAsins: async () => new Map(), seedAsin: async () => undefined }));
vi.mock('@/lib/services/library/library-display', () => ({
  withLibraryDisplayAll: async (rows: unknown[]) => rows,
  loadLinkedRows: async () => [],
  withLibraryDisplay: (book: Record<string, unknown>) => ({ ...book, libraryAsin: null }),
}));
vi.mock('@/lib/services/request-approval.service', () => ({
  decideRequestApproval: decideMock,
  approvalMessage: (r: { accessGranted?: boolean }) => (r.accessGranted ? 'Access granted: the book is already in the library' : 'Request approved and search job triggered'),
}));

const BOOK = { id: 'ab-1', audibleAsin: 'B0HELD0001', title: 'Held', author: 'A', narrator: null, filePath: '/media/A/Held', filesHash: 'h', absItemId: 'abs-1', coverArtUrl: null };
const row = (over: Record<string, unknown> = {}) => ({
  id: 'req-1', userId: 'user-1', type: 'audiobook', status: 'awaiting_approval', accessRequest: false, selectedTorrent: null,
  placedEbookFiles: null, approvalBypassedBy: null, discordCards: null, completedAt: null, createdAt: new Date('2026-12-01T00:00:00Z'),
  audiobook: { ...BOOK, requests: [] }, user: { id: 'user-1', plexUsername: 'carol', avatarUrl: null }, downloadHistory: [], _count: { blockedReleases: 0 },
  ...over,
});

function asUser(role = 'user', url = 'http://localhost/api/requests', body?: unknown) {
  authRequest = { user: { id: role === 'admin' ? 'admin-1' : 'user-1', sub: role === 'admin' ? 'admin-1' : 'user-1', role }, url, nextUrl: new URL(url), json: vi.fn().mockResolvedValue(body), headers: new Headers() };
}

async function createRequest() {
  asUser('user', 'http://localhost/api/requests', { audiobook: { asin: BOOK.audibleAsin, title: 'Held', author: 'A' } });
  const { POST } = await import('@/app/api/requests/route');
  const res = await POST(authRequest as never);
  return { status: res.status, body: await res.json() };
}

describe('access request response shapes (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.backend = 'audiobookshelf';
    settings.tagging = true;
    tagMap.tagByUser = new Map([['user-1', 'req:carol']]);
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'abs-1', asin: BOOK.audibleAsin });
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
    prismaMock.request.findFirst.mockResolvedValue(null);
    prismaMock.request.count.mockResolvedValue(0);
    prismaMock.audiobook.findFirst.mockResolvedValue({ ...BOOK });
    prismaMock.audiobook.update.mockResolvedValue({ ...BOOK });
    prismaMock.configuration.findUnique.mockResolvedValue({ key: 'auto_approve_requests', value: 'false' });
    prismaMock.user.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) =>
      (select && 'role' in select ? { role: 'user', autoApproveRequests: null, plexUsername: 'carol' } : { id: where.id }));
    prismaMock.request.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'req-new', ...data, audiobook: { ...BOOK }, user: { id: 'user-1', plexUsername: 'carol' } }));
  });

  it('POST: 201 for an access request is flagged and has no audiobook filePath, filesHash or absItemId', async () => {
    const res = await createRequest();
    expect(res.status).toBe(201);
    expect(res.body.request).toMatchObject({ accessRequest: true, status: 'awaiting_approval' });
    expect(res.body.request.audiobook).not.toHaveProperty('filePath');
    expect(res.body.request.audiobook).not.toHaveProperty('filesHash');
    expect(res.body.request.audiobook).not.toHaveProperty('absItemId');
  });

  it('POST: a name with no tag of its own answers 409 AccessUnavailable', async () => {
    prismaMock.user.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) =>
      (select && 'role' in select ? { role: 'user', autoApproveRequests: null, plexUsername: 'x' } : { id: where.id }));
    tagMap.tagByUser.delete('user-1');
    const res = await createRequest();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('AccessUnavailable');
  });

  it('tagging off, POST: 409 AlreadyAvailable with the old message; a book not in the library: 201 with no accessRequest key', async () => {
    settings.tagging = false;
    expect(await createRequest()).toEqual({ status: 409, body: { error: 'AlreadyAvailable', message: 'This audiobook is already available in your library' } });

    findPlexMatchMock.mockResolvedValue(null);
    const created = await createRequest();
    expect(created.status).toBe(201);
    expect(created.body.request).not.toHaveProperty('accessRequest');
  });

  it('GET /api/requests: accessRequest only on rows where it is true', async () => {
    prismaMock.request.findMany.mockResolvedValue([row({ id: 'r-normal' }), row({ id: 'r-access', accessRequest: true })]);
    asUser('user', 'http://localhost/api/requests?limit=20');
    const { GET } = await import('@/app/api/requests/route');
    const body = await (await GET(authRequest as never)).json();

    expect(prismaMock.request.findMany).toHaveBeenCalledWith(expect.objectContaining({ omit: { accessRequest: false } }));
    const byId = Object.fromEntries(body.requests.map((r: { id: string }) => [r.id, r]));
    expect(byId['r-normal']).not.toHaveProperty('accessRequest');
    expect(byId['r-access'].accessRequest).toBe(true);
  });

  it('GET pending approval: accessRequest only on rows where it is true', async () => {
    prismaMock.request.findMany.mockResolvedValue([row({ id: 'r-normal' }), row({ id: 'r-access', accessRequest: true })]);
    asUser('admin');
    const { GET } = await import('@/app/api/admin/requests/pending-approval/route');
    const body = await (await GET(authRequest as never)).json();
    const byId = Object.fromEntries(body.requests.map((r: { id: string }) => [r.id, r]));
    expect(byId['r-normal']).not.toHaveProperty('accessRequest');
    expect(byId['r-access'].accessRequest).toBe(true);
  });

  it('GET admin requests: accessRequest only on rows where it is true', async () => {
    prismaMock.request.findMany.mockResolvedValue([row({ id: 'r-normal' }), row({ id: 'r-access', accessRequest: true })]);
    prismaMock.request.count.mockResolvedValue(2);
    asUser('admin', 'http://localhost/api/admin/requests');
    const { GET } = await import('@/app/api/admin/requests/route');
    const res = await GET(authRequest as never);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    const byId = Object.fromEntries(body.requests.map((r: { requestId: string }) => [r.requestId, r]));
    expect(byId['r-normal']).not.toHaveProperty('accessRequest');
    expect(byId['r-access'].accessRequest).toBe(true);
  });

  describe('POST approve', () => {
    const approved = (over: Record<string, unknown>) => ({ ok: true, action: 'approve', status: 'pending', isEbook: false, pickSource: null, droppedPickReason: null, releaseDate: null, request: { id: 'req-1' }, ...over });
    async function approve(body: unknown = { action: 'approve' }) {
      asUser('admin', 'http://localhost/api/admin/requests/req-1/approve', body);
      const { POST } = await import('@/app/api/admin/requests/[id]/approve/route');
      const res = await POST(authRequest as never, { params: Promise.resolve({ id: 'req-1' }) });
      return { status: res.status, body: await res.json() };
    }

    it('a grant: 200 with accessGranted and the access message', async () => {
      decideMock.mockResolvedValue(approved({ status: 'available', accessGranted: true, accessTagged: true }));
      const res = await approve();
      expect(res).toMatchObject({ status: 200, body: { success: true, accessGranted: true, message: 'Access granted: the book is already in the library' } });
    });

    it('an admin pick on an in-library access request: 400, nothing approved', async () => {
      decideMock.mockResolvedValue({ ok: false, code: 'pick_rejected', message: 'This asks for access to a book already in the library: approve it without a release.' });
      const res = await approve({ action: 'approve', selectedTorrent: { title: 'x' } });
      expect(res.status).toBe(400);
    });

    it("a normal approval's JSON has no accessGranted", async () => {
      decideMock.mockResolvedValue(approved({}));
      const res = await approve();
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('accessGranted');
    });
  });
});

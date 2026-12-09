/**
 * Component: Request creator, access requests (#624)
 * Documentation: documentation/features/requester-tags.md
 *
 * A manual request for a book already in the library becomes an access request while ABS
 * requester tags are on: never a search, never the release gate; auto-approval grants it at once.
 * Tagging off, Plex and automatic callers keep today's already_available answer.
 * Real: request-creator, library-access. Mocked: prisma, the matcher, settings, the grant, the queue.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const settings = vi.hoisted(() => ({ backend: 'audiobookshelf', tagging: true }));
const findPlexMatchMock = vi.hoisted(() => vi.fn());
const grantMock = vi.hoisted(() => vi.fn());
const releaseGateMock = vi.hoisted(() => vi.fn());
const tagMapMock = vi.hoisted(() => vi.fn());
const jobQueueMock = vi.hoisted(() => ({ addSearchJob: vi.fn(), addNotificationJob: vi.fn() }));
const rows = vi.hoisted(() => ({
  active: null as null | { status: string; userId: string },
  own: null as null | { id: string; status: string },
  anyActive: null as null | { userId: string },
  ownAvailable: null as null | { id: string },
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => ({ getAudiobookDetails: async () => null }) }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (key: string) => (key === 'system.backend_mode' ? settings.backend : null) }),
}));
vi.mock('@/lib/services/audiobookshelf/requester-tags', () => ({ isRequesterTaggingOn: async () => settings.tagging }));
vi.mock('@/lib/services/audiobookshelf/requester-tag-users', () => ({ loadRequesterTagMap: tagMapMock }));
vi.mock('@/lib/services/request-approval-access', () => ({ grantAccessRequest: grantMock }));
vi.mock('@/lib/services/release-gate', () => ({ shouldWaitForRelease: releaseGateMock }));
vi.mock('@/lib/services/works.service', () => ({ getSiblingAsins: async () => new Map(), seedAsin: async () => undefined }));

const BOOK = { asin: 'B0HELD0001', title: 'Held Book', author: 'Author' };
const LIBRARY_BOOK = { id: 'ab-1', audibleAsin: BOOK.asin, title: 'Held Book', author: 'Author', narrator: null, filePath: '/media/Author/Held Book', filesHash: 'f'.repeat(64), absItemId: 'abs-1', coverArtUrl: null };

type Where = { status?: string | { in?: string[]; notIn?: string[] }; userId?: string; id?: string } & Record<string, unknown>;
function findFirst({ where }: { where: Where }) {
  const status = typeof where.status === 'object' ? where.status : null;
  if (status?.in) return rows.active; // downloaded/available for the ASIN
  if (where.status === 'available' && where.userId) return rows.ownAvailable; // library-access: the user's own copy
  if (status?.notIn) return rows.anyActive;
  if (where.userId) return rows.own;
  return null;
}

async function create(userId = 'user-1', options: Record<string, unknown> = { bypassIgnore: true }) {
  const { createRequestForUser } = await import('@/lib/services/request-creator.service');
  return createRequestForUser(userId, BOOK, options);
}
const createdData = () => prismaMock.request.create.mock.calls[0]?.[0]?.data;

describe('createRequestForUser: access requests (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.backend = 'audiobookshelf';
    settings.tagging = true;
    Object.assign(rows, { active: null, own: null, anyActive: null, ownAvailable: null });
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'abs-1', asin: BOOK.asin });
    tagMapMock.mockResolvedValue({ tagByUser: new Map([['user-1', 'req:carol'], ['admin-1', 'req:admin']]) });
    releaseGateMock.mockResolvedValue(false);
    jobQueueMock.addSearchJob.mockResolvedValue(undefined);
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
    prismaMock.request.findFirst.mockImplementation(async (args: { where: Where }) => findFirst(args));
    prismaMock.request.count.mockResolvedValue(0);
    prismaMock.audiobook.findFirst.mockResolvedValue(LIBRARY_BOOK);
    prismaMock.audiobook.update.mockResolvedValue(LIBRARY_BOOK);
    prismaMock.user.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: Where }) => {
      if (select && 'role' in select) return { role: where.id === 'admin-1' ? 'admin' : 'user', autoApproveRequests: false, plexUsername: 'carol' };
      return { id: where.id };
    });
    prismaMock.request.create.mockImplementation(async ({ data }: { data: Where }) => ({
      id: 'req-new', ...data, audiobook: { ...LIBRARY_BOOK }, user: { id: data.userId, plexUsername: 'carol' },
    }));
    grantMock.mockResolvedValue({ kind: 'not_in_library' });
  });

  it('needs approval: an access request awaiting approval, pending notification, no search, no release gate', async () => {
    const result = await create();

    expect(result.success).toBe(true);
    expect(createdData()).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
    expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
    expect(releaseGateMock).not.toHaveBeenCalled();
    expect(grantMock).not.toHaveBeenCalled();
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalledWith('request_pending_approval', 'req-new', 'Held Book', 'Author', 'carol');
  });

  it('the returned row is flagged and carries no stored path, files hash or item id', async () => {
    const result = await create();
    const shown = JSON.parse(JSON.stringify(result.success && result.request));
    expect(shown.accessRequest).toBe(true);
    expect(shown.audiobook).not.toHaveProperty('filePath');
    expect(shown.audiobook).not.toHaveProperty('filesHash');
    expect(shown.audiobook).not.toHaveProperty('absItemId');
    expect(shown.audiobook.title).toBe('Held Book');
  });

  it('auto-approved: granted at once; no search, no pending or approved notification; the granted row is stripped too', async () => {
    prismaMock.user.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: Where }) =>
      (select && 'role' in select ? { role: 'user', autoApproveRequests: true, plexUsername: 'carol' } : { id: where.id }));
    grantMock.mockResolvedValue({ kind: 'granted', tagged: true, request: { id: 'req-new', status: 'available', audiobook: { ...LIBRARY_BOOK } } });
    const result = await create();

    expect(grantMock).toHaveBeenCalledWith('req-new', expect.anything());
    expect(result).toMatchObject({ success: true, accessTagged: true, request: { status: 'available', accessRequest: true } });
    expect(JSON.parse(JSON.stringify(result.success && result.request)).audiobook).not.toHaveProperty('filePath');
    expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
    expect(jobQueueMock.addNotificationJob).not.toHaveBeenCalled();
  });

  it('admin: granted at once', async () => {
    grantMock.mockResolvedValue({ kind: 'granted', tagged: true, request: { id: 'req-new', status: 'available', audiobook: {} } });
    const result = await create('admin-1');
    expect(createdData()).toMatchObject({ accessRequest: true });
    expect(result).toMatchObject({ success: true, request: { status: 'available' } });
  });

  it('auto-approved but the grant finds the book gone: stays waiting, admins notified, no search', async () => {
    const result = await create('admin-1');
    expect(result).toMatchObject({ success: true, request: { status: 'awaiting_approval', accessRequest: true } });
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalledWith('request_pending_approval', 'req-new', 'Held Book', 'Author', 'carol');
    expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
  });

  it("another user's available request (no library match needed) also makes an access request", async () => {
    rows.active = { status: 'available', userId: 'alice' };
    findPlexMatchMock.mockResolvedValue(null);
    await create();
    expect(createdData()).toMatchObject({ accessRequest: true, status: 'awaiting_approval' });
    expect(findPlexMatchMock).not.toHaveBeenCalled();
  });

  it("another user's waiting request does not block it", async () => {
    rows.anyActive = { userId: 'dave' };
    const result = await create();
    expect(result.success).toBe(true);
    expect(createdData()).toMatchObject({ accessRequest: true });
  });

  it('the user already has the book: already_available, nothing created', async () => {
    rows.active = { status: 'available', userId: 'user-1' };
    rows.ownAvailable = { id: 'own' };
    expect(await create()).toMatchObject({ success: false, reason: 'already_available' });
    expect(prismaMock.request.create).not.toHaveBeenCalled();
  });

  it('a name with no tag of its own: access_unavailable, nothing created', async () => {
    const result = await create('user-9');
    expect(result).toMatchObject({ success: false, reason: 'access_unavailable' });
    expect(prismaMock.request.create).not.toHaveBeenCalled();
  });

  it('automatic callers are refused without reading tag settings', async () => {
    expect(await create('user-1', { automatic: true })).toMatchObject({ success: false, reason: 'already_available' });
    expect(tagMapMock).not.toHaveBeenCalled();
    expect(prismaMock.request.create).not.toHaveBeenCalled();
  });

  it('a downloaded book is still being_processed', async () => {
    rows.active = { status: 'downloaded', userId: 'alice' };
    expect(await create()).toMatchObject({ success: false, reason: 'being_processed' });
  });

  it('not in the library: a normal request with no accessRequest field', async () => {
    findPlexMatchMock.mockResolvedValue(null);
    const result = await create();
    expect(result.success).toBe(true);
    expect(createdData()).not.toHaveProperty('accessRequest');
    expect(result.success && result.request).not.toHaveProperty('accessRequest');
  });

  it.each([
    ['tagging off', () => { settings.tagging = false; }],
    ['Plex backend', () => { settings.backend = 'plex'; }],
  ])("%s: an in-library book still answers already_available with main's message and creates nothing", async (_label, arrange) => {
    arrange();
    expect(await create()).toEqual({ success: false, reason: 'already_available', message: 'This audiobook is already available in your library' });
    expect(prismaMock.request.create).not.toHaveBeenCalled();
  });

  it("a request whose id is not the library book's ASIN gets main's answer: already_available, nothing created or granted", async () => {
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'abs-1', asin: 'B0SOMEOTHER' });
    expect(await create()).toEqual({ success: false, reason: 'already_available', message: 'This audiobook is already available in your library' });
    expect(prismaMock.request.create).not.toHaveBeenCalled();
    expect(grantMock).not.toHaveBeenCalled();
  });

  it('a granted access request of another user never holds the book: the available-request lookup reads only other rows', async () => {
    await create();
    expect(prismaMock.request.findFirst).toHaveBeenCalledWith({
      where: { audiobook: { audibleAsin: BOOK.asin }, type: 'audiobook', status: { in: ['downloaded', 'available'] }, deletedAt: null, accessRequest: false },
    });
  });

  it('an access request never carries the Explicit mark, even when asked for', async () => {
    await create('user-1', { bypassIgnore: true, explicit: true });
    expect(createdData()).toMatchObject({ accessRequest: true, explicit: false });
  });

  it('the auto-grant throws: the request waits for approval, admins get the needs-approval notice, success as for any waiting request', async () => {
    prismaMock.user.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: Where }) =>
      (select && 'role' in select ? { role: 'user', autoApproveRequests: true, plexUsername: 'carol' } : { id: where.id }));
    grantMock.mockRejectedValue(new Error('database unavailable'));
    const result = await create();

    expect(result).toMatchObject({ success: true, request: { id: 'req-new', status: 'awaiting_approval', accessRequest: true } });
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalledWith('request_pending_approval', 'req-new', 'Held Book', 'Author', 'carol');
    expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
  });
});

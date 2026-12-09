/**
 * Component: Shared approval service, access requests (#624)
 * Documentation: documentation/admin-features/request-approval.md
 *
 * Approving an access request whose book is in the library grants it at every entry (web, bulk
 * through the route, Discord button, API token): available, approval record cleared, the
 * requester's tag step for that book; never a search job, a download job or a download record.
 * Real: request-approval.service, -start, -access, library-access, the Discord button handler.
 * Mocked: prisma (stateful fake), the library matcher, the tag writer, the job queue, settings.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIOBOOK, createFakeDb, resetFakeDb, seedRequest } from './approval-db-fake';
import { fakeStep, lastText } from './discord-request-fakes';

const db = vi.hoisted(() => ({ rows: new Map(), histories: [], hooks: {} }) as ReturnType<typeof createFakeDb>);
const state = vi.hoisted(() => ({ availableCount: 0, tagging: true, tagFails: false, configFails: false }));
const jobQueueMock = vi.hoisted(() => ({
  addDownloadJob: vi.fn(),
  addStartDirectDownloadJob: vi.fn(),
  addSearchJob: vi.fn(),
  addSearchEbookJob: vi.fn(),
  addNotificationJob: vi.fn(),
}));
const findPlexMatchMock = vi.hoisted(() => vi.fn());
const applyItemMarksMock = vi.hoisted(() => vi.fn());
const guardMock = vi.hoisted(() => vi.fn());
const facadeMock = vi.hoisted(() => ({ decision: vi.fn(), refresh: vi.fn() }));
const audiobookUpdate = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', async () => {
  const fake = (await import('./approval-db-fake')).fakePrisma(db) as unknown as { prisma: Record<string, Record<string, unknown>> };
  fake.prisma.request.count = vi.fn(async () => state.availableCount);
  fake.prisma.audiobook = { update: audiobookUpdate };
  fake.prisma.user = {
    findUnique: vi.fn(async () => ({ id: 'admin-1', plexUsername: 'boss', role: 'admin', registrationStatus: 'approved', deletedAt: null })),
  };
  return fake;
});
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/services/release-gate', () => ({ shouldWaitForRelease: async () => false }));
vi.mock('@/lib/services/download-selection-guard', () => ({ guardTorrentSelection: guardMock, guardEbookSelection: guardMock }));
vi.mock('@/lib/services/discord/discord-runtime', () => ({
  syncDiscordApprovalDecision: facadeMock.decision,
  refreshDiscordRequestCards: facadeMock.refresh,
}));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({
    get: async (key: string) => {
      if (state.configFails) throw new Error('settings unavailable');
      return key === 'system.backend_mode' ? 'audiobookshelf' : null;
    },
  }),
}));
vi.mock('@/lib/services/audiobookshelf/requester-tags', () => ({
  isRequesterTaggingOn: async () => state.tagging,
  applyItemMarks: applyItemMarksMock,
}));
vi.mock('@/lib/services/audiobookshelf/explicit-flag', () => ({ isExplicitMarkOn: async () => false }));
vi.mock('@/lib/services/audiobookshelf/requester-tag-users', () => ({
  loadRequesterTagMap: async () => ({ tagByUser: new Map([['user-2', 'req:reader']]) }),
}));
vi.mock('@/lib/utils/logger', () => ({
  RMABLogger: { create: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));

const ID = '0b6f2c1e-4d6a-4c1e-9a8b-1f2e3d4c5b6a';
const PICK = { guid: 'g', title: 'Release', downloadUrl: 'magnet:?xt=urn:btih:abc' };
type Via = 'web' | 'discord' | 'api_token';

async function decide(action: 'approve' | 'deny', via: Via = 'web', adminSelectedTorrent?: unknown) {
  const { decideRequestApproval } = await import('@/lib/services/request-approval.service');
  return decideRequestApproval({ requestId: ID, action, adminId: 'admin-1', via, adminSelectedTorrent });
}

const seedAccess = (over: Record<string, unknown> = {}) => seedRequest(db, { accessRequest: true, placedEbookFiles: null, ...over });

function expectNothingQueued() {
  expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
  expect(jobQueueMock.addSearchEbookJob).not.toHaveBeenCalled();
  expect(jobQueueMock.addDownloadJob).not.toHaveBeenCalled();
  expect(jobQueueMock.addStartDirectDownloadJob).not.toHaveBeenCalled();
  expect(db.histories).toHaveLength(0);
}

describe('approving an access request (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFakeDb(db);
    state.availableCount = 0;
    state.tagging = true;
    state.tagFails = false;
    state.configFails = false;
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'abs-item-1', asin: AUDIOBOOK.audibleAsin });
    applyItemMarksMock.mockImplementation(async () => {
      if (state.tagFails) throw new Error('ABS down');
      return { tagged: 1, alreadyTagged: 0, failed: 0 };
    });
    guardMock.mockImplementation(async (pick: unknown) => ({ ok: true, value: pick }));
    audiobookUpdate.mockResolvedValue({});
  });

  it.each<Via>(['web', 'discord', 'api_token'])('via %s: granted; no search job, no download job, no download record', async (via) => {
    seedAccess({ approvalBypassedBy: 'asin_match:awaiting_approval' });
    const result = await decide('approve', via);

    expect(result).toMatchObject({ ok: true, action: 'approve', status: 'available', accessGranted: true, accessTagged: true, pickSource: null });
    expectNothingQueued();
    expect(db.rows.get(ID)).toMatchObject({ status: 'available', approvalBypassedBy: null, accessRequest: true });
    // the tag only: an access request never sets the Explicit flag
    expect(applyItemMarksMock).toHaveBeenCalledWith(expect.objectContaining({ deliveredBookIds: [AUDIOBOOK.id], listedItems: [], tagging: true, explicit: false }));
    // request_available from the grant; never request_approved
    expect(jobQueueMock.addNotificationJob.mock.calls.map((c) => c[0])).toEqual(['request_available']);
    expect(facadeMock.decision).toHaveBeenCalledWith(ID, 'approved');
    expect(audiobookUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ absItemId: 'abs-item-1' }) }));
  });

  it('the Discord Approve button grants it: no search, no download; the reply says nothing was downloaded and the tag is on', async () => {
    seedAccess();
    const { encodeApprovalCustomId } = await import('@/lib/services/discord/discord-custom-id');
    const { handleApprovalComponent } = await import('@/lib/services/discord/approval/discord-approval-handler');
    const step = fakeStep('button', { customId: encodeApprovalCustomId('approve', ID) });
    await handleApprovalComponent(step as never);

    expectNothingQueued();
    expect(db.rows.get(ID)!.status).toBe('available');
    expect(lastText(step)).toBe('Approved. The book was already in the library, so nothing was downloaded. Access was granted in Audiobookshelf.');
  });

  it('a book held only through another user\'s available request (no library match) is granted, never searched', async () => {
    seedAccess();
    state.availableCount = 1;
    findPlexMatchMock.mockResolvedValue(null);
    const result = await decide('approve');

    expect(result).toMatchObject({ ok: true, status: 'available', accessGranted: true });
    expectNothingQueued();
    expect(audiobookUpdate).not.toHaveBeenCalled();
  });

  it('a failed tag write never undoes the grant; accessTagged is false', async () => {
    seedAccess();
    state.tagFails = true;
    const result = await decide('approve');
    expect(result).toMatchObject({ ok: true, status: 'available', accessGranted: true, accessTagged: false });
    expect(db.rows.get(ID)!.status).toBe('available');
  });

  it('tagging turned off before approval: granted, no tag claimed', async () => {
    seedAccess();
    state.tagging = false;
    applyItemMarksMock.mockResolvedValue({ tagged: 0, alreadyTagged: 0, failed: 0 });
    expect(await decide('approve')).toMatchObject({ ok: true, status: 'available', accessGranted: true, accessTagged: false });
  });

  it('two approvals at once: one grant, the other invalid_status available', async () => {
    seedAccess();
    const results = await Promise.all([decide('approve', 'web'), decide('approve', 'discord')]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, code: 'invalid_status', currentStatus: 'available' });
    expect(jobQueueMock.addNotificationJob).toHaveBeenCalledTimes(1);
    expectNothingQueued();
  });

  it('approve and deny at once: exactly one decision', async () => {
    seedAccess();
    const [approved, denied] = await Promise.all([decide('approve'), decide('deny')]);
    expect(denied).toMatchObject({ ok: true, action: 'deny' });
    expect(approved).toEqual({ ok: false, code: 'invalid_status', currentStatus: 'denied' });
    expect(db.rows.get(ID)!.status).toBe('denied');
    expect(applyItemMarksMock).not.toHaveBeenCalled();
  });

  it('admin pick while the book is in the library: pick_rejected, nothing written', async () => {
    seedAccess();
    const result = await decide('approve', 'web', PICK);
    expect(result).toEqual({ ok: false, code: 'pick_rejected', message: 'This asks for access to a book already in the library: approve it without a release.' });
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
    expectNothingQueued();
  });

  it('book left the library: the flag is cleared and it is approved as a normal request (search)', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue(null);
    const result = await decide('approve');
    expect(result).toMatchObject({ ok: true, status: 'pending' });
    expect(result).not.toHaveProperty('accessGranted');
    expect(db.rows.get(ID)).toMatchObject({ status: 'pending', accessRequest: false });
    expect(jobQueueMock.addSearchJob).toHaveBeenCalledTimes(1);
  });

  it('admin pick after the book left the library: the pick downloads', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue(null);
    const result = await decide('approve', 'web', PICK);
    expect(result).toMatchObject({ ok: true, status: 'downloading', pickSource: 'admin' });
    expect(jobQueueMock.addDownloadJob).toHaveBeenCalledTimes(1);
  });

  it('grantAccessRequest: the book is not in the library: not_in_library, nothing written', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue(null);
    const { grantAccessRequest } = await import('@/lib/services/request-approval-access');
    expect(await grantAccessRequest(ID)).toEqual({ kind: 'not_in_library' });
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
    expect(jobQueueMock.addNotificationJob).not.toHaveBeenCalled();
    expect(applyItemMarksMock).not.toHaveBeenCalled();
  });

  it.each([
    ['not an access request', { accessRequest: false }],
    ['no longer waiting', { status: 'denied' }],
    ['deleted', { deletedAt: new Date() }],
  ])('grantAccessRequest: lost when %s; nothing written', async (_label, over) => {
    seedAccess(over);
    const before = { ...db.rows.get(ID) };
    const { grantAccessRequest } = await import('@/lib/services/request-approval-access');
    expect(await grantAccessRequest(ID)).toEqual({ kind: 'lost' });
    expect(db.rows.get(ID)).toEqual(before);
  });

  it('the grant does not tag on a looser library match, and copies no item id from it', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'abs-item-other', asin: 'B0SOMEOTHER' });
    const { grantAccessRequest } = await import('@/lib/services/request-approval-access');
    expect(await grantAccessRequest(ID)).toEqual({ kind: 'not_in_library' });
    expect(applyItemMarksMock).not.toHaveBeenCalled();
    expect(audiobookUpdate).not.toHaveBeenCalled();
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
  });

  it('book left the library and the admin pick is rejected: nothing changed, the flag stays', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue(null);
    guardMock.mockResolvedValue({ ok: false, retryable: false, error: 'not a release' });
    const result = await decide('approve', 'web', PICK);
    expect(result).toMatchObject({ ok: false, code: 'pick_rejected' });
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
  });

  it('book left the library and the release source is unreachable: nothing changed, the flag stays', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue(null);
    guardMock.mockResolvedValue({ ok: false, retryable: true, error: 'indexer down' });
    const result = await decide('approve', 'web', PICK);
    expect(result).toMatchObject({ ok: false, code: 'source_unavailable' });
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
  });

  it('book left the library and the search cannot be queued: back to waiting with the flag set again', async () => {
    seedAccess();
    findPlexMatchMock.mockResolvedValue(null);
    jobQueueMock.addSearchJob.mockRejectedValueOnce(new Error('queue down'));
    await expect(decide('approve')).rejects.toThrow('queue down');
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
  });

  it('settings cannot be read during the grant: the approval fails with nothing changed', async () => {
    seedAccess();
    state.configFails = true;
    await expect(decide('approve')).rejects.toThrow('settings unavailable');
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true, approvalBypassedBy: null });
    expectNothingQueued();
    expect(applyItemMarksMock).not.toHaveBeenCalled();
  });

  it('a read that misses the flag never starts a search: the approval claim states the flag it expects', async () => {
    seedAccess();
    const { prisma } = await import('@/lib/db');
    const findFirst = prisma.request.findFirst as unknown as ReturnType<typeof vi.fn>;
    const real = findFirst.getMockImplementation()!;
    findFirst.mockImplementationOnce(async (args: { omit?: unknown }) => real({ ...args, omit: undefined }));
    const result = await decide('approve');
    expect(result).toEqual({ ok: false, code: 'invalid_status', currentStatus: 'awaiting_approval' });
    expectNothingQueued();
    expect(db.rows.get(ID)).toMatchObject({ status: 'awaiting_approval', accessRequest: true });
  });

  it('a normal request never reaches the access branch', async () => {
    seedRequest(db, { placedEbookFiles: null });
    const result = await decide('approve');
    expect(result).toMatchObject({ ok: true, status: 'pending' });
    expect(findPlexMatchMock).not.toHaveBeenCalled();
    expect(applyItemMarksMock).not.toHaveBeenCalled();
    expect(jobQueueMock.addSearchJob).toHaveBeenCalledTimes(1);
  });
});

/**
 * Component: Library match step and requester tags, access requests (#624)
 * Documentation: documentation/features/requester-tags.md
 *
 * The match step leaves an access request awaiting approval alone (its approval grants it); a
 * normal request awaiting approval is still matched and marked. An admin's granted access request
 * (no download record) is tagged on delivery and backfill; an admin's import still is not.
 * Real: match-requests, requester-tags. Mocked: prisma (in-memory holder), the matcher, settings, writeABSItem.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';
import { createLibraryDb, resetLibraryDb, wireLibraryDb, type Row } from '../helpers/library-link-db';
import type { RMABLogger } from '@/lib/utils/logger';
import type { LibraryItem } from '@/lib/services/library/ILibraryService';

const prismaMock = createPrismaMock();
const state = vi.hoisted(() => ({ tagCalls: [] as Array<{ itemId: string; tags?: string[] }> }));
const jobQueueMock = vi.hoisted(() => ({ addNotificationJob: vi.fn() }));
const findPlexMatchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (key: string) => (key === 'audiobookshelf.tag_requester' ? 'true' : null), clearCache: () => {} }),
}));
vi.mock('@/lib/services/audiobookshelf/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/audiobookshelf/api')>()),
  writeABSItem: async (itemId: string, want: { tags?: string[] }) => {
    state.tagCalls.push({ itemId, ...want });
    return { tags: 'added', addedTags: want.tags ?? [], explicit: 'none' };
  },
}));

const db = createLibraryDb();
const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as RMABLogger;
const request = (id: string, userId: string, status: string, over: Row = {}) =>
  db.requests.push({ id, audiobookId: 'ab-1', userId, type: 'audiobook', status, deletedAt: null, approvalBypassedBy: null, errorMessage: null, accessRequest: false, ...over });

async function scan() {
  const { matchRequestsToLibrary } = await import('@/lib/services/library/match-requests');
  return matchRequestsToLibrary({ backendMode: 'audiobookshelf', libraryId: 'lib-1', listedItems: [], logger });
}
async function backfill(listedItems: LibraryItem[]) {
  const { applyItemMarks } = await import('@/lib/services/audiobookshelf/requester-tags');
  return applyItemMarks({ deliveredBookIds: [], listedItems, logger, tagging: true, explicit: false, mode: 'backfill' });
}
const listed = (itemId: string): LibraryItem => ({ id: itemId, externalId: itemId, title: itemId, author: 'A', addedAt: new Date(), updatedAt: new Date(), tags: [] });

describe('access requests in the match step and tagging (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLibraryDb(db);
    wireLibraryDb(prismaMock, db, '/media/audiobooks');
    state.tagCalls = [];
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'abs-item', title: 'Book' });
    db.audiobooks.push({ id: 'ab-1', audibleAsin: 'B0HELD0001', title: 'Book', author: 'A', narrator: null, filePath: null, absItemId: 'abs-item' });
    db.users.push(
      { id: 'u-carol', plexUsername: 'carol', deletedAt: null, registrationStatus: 'approved', role: 'user' },
      { id: 'u-admin', plexUsername: 'boss', deletedAt: null, registrationStatus: 'approved', role: 'admin' },
    );
  });

  it('a scan leaves an access request awaiting approval alone: not completed, not marked, not tagged', async () => {
    request('r-access', 'u-carol', 'awaiting_approval', { accessRequest: true });
    await scan();

    expect(db.requests[0]).toMatchObject({ status: 'awaiting_approval', approvalBypassedBy: null });
    expect(state.tagCalls).toHaveLength(0);
    expect(jobQueueMock.addNotificationJob).not.toHaveBeenCalled();
    expect(prismaMock.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ NOT: [{ accessRequest: true, status: 'awaiting_approval' }] }),
    }));
  });

  it('a normal request awaiting approval is still matched and marked', async () => {
    request('r-normal', 'u-carol', 'awaiting_approval');
    await scan();
    expect(db.requests[0]).toMatchObject({ status: 'available', approvalBypassedBy: 'asin_match:awaiting_approval' });
  });

  it("an admin's granted access request (never downloaded) is tagged on backfill; an admin's import is not", async () => {
    request('r-admin-access', 'u-admin', 'available', { accessRequest: true, _count: { downloadHistory: 0 } });
    await backfill([listed('abs-item')]);
    expect(state.tagCalls).toEqual([{ itemId: 'abs-item', tags: ['req:boss'] }]);

    state.tagCalls = [];
    db.requests[0].accessRequest = false;
    await backfill([listed('abs-item')]);
    expect(state.tagCalls).toHaveLength(0);
  });
});

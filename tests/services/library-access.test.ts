/**
 * Component: Library access requests: refusal, search states, the in-library test (#624)
 * Documentation: documentation/features/requester-tags.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const settings = vi.hoisted(() => ({ backend: 'audiobookshelf' as string, tagging: true }));
const tagMap = vi.hoisted(() => ({ tagByUser: new Map<string, string>() }));
const findPlexMatchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (key: string) => (key === 'system.backend_mode' ? settings.backend : null) }),
}));
vi.mock('@/lib/services/audiobookshelf/requester-tags', () => ({ isRequesterTaggingOn: async () => settings.tagging }));
vi.mock('@/lib/services/audiobookshelf/requester-tag-users', () => ({ loadRequesterTagMap: async () => tagMap }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));

const service = () => import('@/lib/services/library-access.service');
const BOOK = { asin: 'B0HELD0001', title: 'Held', author: 'A' };

describe('library access (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.backend = 'audiobookshelf';
    settings.tagging = true;
    tagMap.tagByUser = new Map([['user-1', 'req:carol'], ['admin-1', 'req:admin']]);
    prismaMock.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'ghost' ? null : { id: where.id }));
    prismaMock.request.findFirst.mockResolvedValue(null);
    prismaMock.request.findMany.mockResolvedValue([]);
    prismaMock.request.count.mockResolvedValue(0);
    findPlexMatchMock.mockResolvedValue(null);
  });

  describe('accessRequestRefusal', () => {
    it('null (make an access request) for a user with a tag of their own, and for an admin', async () => {
      const { accessRequestRefusal } = await service();
      expect(await accessRequestRefusal('user-1', BOOK.asin)).toBeNull();
      expect(await accessRequestRefusal('admin-1', BOOK.asin)).toBeNull();
    });

    it('already_available when the user has their own available request', async () => {
      prismaMock.request.findFirst.mockResolvedValue({ id: 'own' });
      const { accessRequestRefusal } = await service();
      expect(await accessRequestRefusal('user-1', BOOK.asin)).toMatchObject({ reason: 'already_available' });
      expect(prismaMock.request.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { userId: 'user-1', type: 'audiobook', status: 'available', deletedAt: null, audiobook: { audibleAsin: BOOK.asin } },
      }));
    });

    it('access_unavailable when the name gives no tag of its own (shared, untaggable, pending)', async () => {
      const { accessRequestRefusal } = await service();
      expect(await accessRequestRefusal('user-9', BOOK.asin)).toMatchObject({ reason: 'access_unavailable' });
    });

    it.each([
      ['tagging off', () => { settings.tagging = false; }, 'user-1'],
      ['Plex backend', () => { settings.backend = 'plex'; }, 'user-1'],
      ['unknown user', () => {}, 'ghost'],
    ])('already_available with main\'s message when %s', async (_label, arrange, userId) => {
      arrange();
      const { accessRequestRefusal } = await service();
      expect(await accessRequestRefusal(userId, BOOK.asin)).toEqual({
        success: false, reason: 'already_available', message: 'This audiobook is already available in your library',
      });
    });
  });

  describe('libraryAccessStates', () => {
    const own = (asin: string, status: string, accessRequest = false) => ({ status, accessRequest, audiobook: { audibleAsin: asin } });

    it('request / requested / denied / nothing per ASIN (newest own request decides)', async () => {
      prismaMock.request.findMany.mockResolvedValue([
        own('B0REQ', 'awaiting_approval', true),
        own('B0DEN', 'denied', true),
        own('B0MINE', 'available'),
        own('B0FAIL', 'failed'),
        own('B0FAIL', 'available'), // older
        own('B0NORMDEN', 'denied'),
      ]);
      const { libraryAccessStates } = await service();
      const states = await libraryAccessStates('user-1', ['B0NONE', 'B0REQ', 'B0DEN', 'B0MINE', 'B0FAIL', 'B0NORMDEN']);
      expect(Object.fromEntries(states)).toEqual({ B0NONE: 'request', B0REQ: 'requested', B0DEN: 'denied', B0FAIL: 'request' });
    });

    it('empty when tagging is off, with no request read', async () => {
      settings.tagging = false;
      const { libraryAccessStates } = await service();
      expect((await libraryAccessStates('user-1', ['B0X'])).size).toBe(0);
      expect(prismaMock.request.findMany).not.toHaveBeenCalled();
    });

    it('never throws: a failed read offers nothing', async () => {
      prismaMock.request.findMany.mockRejectedValue(new Error('db down'));
      const { libraryAccessStates } = await service();
      expect((await libraryAccessStates('user-1', ['B0X'])).size).toBe(0);
    });
  });

  describe('libraryHolding (one test for creator, grant and approval)', () => {
    it('another live available request for the ASIN that is not an access request holds the book even with no library match (#284/#325a)', async () => {
      prismaMock.request.count.mockResolvedValue(1);
      const { libraryHolding } = await service();
      expect(await libraryHolding(BOOK)).toEqual({ via: 'request' });
      expect(findPlexMatchMock).not.toHaveBeenCalled();
      expect(prismaMock.request.count).toHaveBeenCalledWith({
        where: { audiobook: { audibleAsin: BOOK.asin }, type: 'audiobook', status: 'available', deletedAt: null, accessRequest: false },
      });
    });

    it('an access request never holds the book: only the library match decides', async () => {
      // the count reads only rows that are not access requests; a granted access request is not one of them
      prismaMock.request.count.mockImplementation(async ({ where }: { where: { accessRequest?: boolean } }) => (where.accessRequest === false ? 0 : 1));
      const { libraryHolding } = await service();
      expect(await libraryHolding(BOOK)).toBeNull();
    });

    it("a library item whose ASIN equals the book's holds it (any case); neither: null", async () => {
      const { libraryHolding } = await service();
      expect(await libraryHolding(BOOK)).toBeNull();
      findPlexMatchMock.mockResolvedValue({ plexGuid: 'item-1', asin: BOOK.asin.toLowerCase() });
      expect(await libraryHolding(BOOK)).toEqual({ via: 'library', plexGuid: 'item-1' });
    });

    it('a library match whose ASIN differs from the requested id is only a looser match: not grantable', async () => {
      const { libraryHolding, grantable } = await service();
      for (const asin of ['B0OTHER001', null]) {
        findPlexMatchMock.mockResolvedValue({ plexGuid: 'item-1', asin });
        const holding = await libraryHolding(BOOK);
        expect(holding).toEqual({ via: 'loose' });
        expect(grantable(holding)).toBe(false);
      }
      expect(grantable({ via: 'request' })).toBe(true);
      expect(grantable({ via: 'library', plexGuid: 'item-1' })).toBe(true);
      expect(grantable(null)).toBe(false);
    });

    it('a caller that already looked the request up is not read twice', async () => {
      const { libraryHolding } = await service();
      expect(await libraryHolding(BOOK, true)).toEqual({ via: 'request' });
      expect(await libraryHolding(BOOK, false)).toBeNull();
      expect(prismaMock.request.count).not.toHaveBeenCalled();
    });
  });
});

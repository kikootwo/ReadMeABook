/**
 * Component: Audiobook Matcher Tests, access requests on search cards (#624)
 * Documentation: documentation/features/requester-tags.md
 *
 * `libraryAccess` is set from direct ASIN matches only, before the edition and works-sibling
 * marking: a card owned through another edition or a sibling behaves exactly as before. The card's
 * request info (routing for the details modal) never comes from an access request.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = { ...createPrismaMock(), reportedIssue: { findMany: vi.fn() } };
const siblingsMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('@/lib/services/works.service', () => ({ getSiblingAsins: siblingsMock }));
vi.mock('@/lib/services/library-access.service', () => ({ applyLibraryAccess: applyMock }));

const { enrichAudiobooksWithMatches } = await import('@/lib/utils/audiobook-matcher');

const DIRECT = 'B0DIRECT01';
const EDITION_CARD = 'B0EDITION1';
const EDITION_HELD = 'B0HELDED01';
const SIBLING_CARD = 'B0SIBLING1';
const SIBLING_HELD = 'B0SIBHELD1';
const NOT_HELD = 'B0NOTHELD1';
const library = [DIRECT, EDITION_HELD, SIBLING_HELD].map((asin) => ({ asin, plexGuid: `item-${asin}`, plexRatingKey: null, title: 'T', author: 'A' }));
const cards = [DIRECT, EDITION_CARD, SIBLING_CARD, NOT_HELD].map((asin) => ({ asin, title: 'T', author: 'A' }));

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.plexLibrary.findMany.mockImplementation(async (args: { where: { OR?: Array<{ asin?: string }>; asin?: { in: string[] } } }) => {
    const wanted = args.where.asin?.in ?? (args.where.OR ?? []).map((c) => c.asin).filter(Boolean);
    return library.filter((item) => wanted.includes(item.asin));
  });
  prismaMock.audiobook.findMany.mockResolvedValue([]);
  prismaMock.reportedIssue.findMany.mockResolvedValue([]);
  siblingsMock.mockImplementation(async (asins: string[]) => new Map(asins.filter((a) => a === SIBLING_CARD).map((a) => [a, [SIBLING_HELD]])));
  applyMock.mockImplementation(async (results: Array<Record<string, unknown>>) => {
    for (const r of results) r.libraryAccess = 'request';
  });
});

describe('enrichAudiobooksWithMatches: libraryAccess (#624)', () => {
  it('only direct matches are offered access; edition- and sibling-owned cards carry no libraryAccess', async () => {
    const results = await enrichAudiobooksWithMatches(cards, 'user-1', new Map([[EDITION_CARD, [EDITION_HELD]]]));

    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applyMock.mock.calls[0][0].map((r: { asin: string }) => r.asin)).toEqual([DIRECT]);
    expect(applyMock.mock.calls[0][1]).toBe('user-1');
    const byAsin = Object.fromEntries(results.map((r) => [r.asin, r as Record<string, unknown>]));
    expect(byAsin[DIRECT].libraryAccess).toBe('request');
    expect(byAsin[EDITION_CARD]).toMatchObject({ isAvailable: true });
    expect(byAsin[EDITION_CARD]).not.toHaveProperty('libraryAccess');
    expect(byAsin[SIBLING_CARD]).toMatchObject({ isAvailable: true });
    expect(byAsin[SIBLING_CARD]).not.toHaveProperty('libraryAccess');
    expect(byAsin[NOT_HELD]).not.toHaveProperty('libraryAccess');
  });

  it('no caller: no access lookup', async () => {
    await enrichAudiobooksWithMatches(cards);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('nothing to offer: no libraryAccess key on any result', async () => {
    applyMock.mockResolvedValue(undefined);
    const results = await enrichAudiobooksWithMatches(cards, 'user-1');
    for (const r of results) expect(r).not.toHaveProperty('libraryAccess');
  });

  it("the card's request info skips access requests", async () => {
    await enrichAudiobooksWithMatches(cards, 'user-1');
    expect(prismaMock.audiobook.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        requests: expect.objectContaining({ where: { deletedAt: null, type: 'audiobook', accessRequest: false } }),
      }),
    }));
  });
});

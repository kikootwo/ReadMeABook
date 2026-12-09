/**
 * Component: Watched Lists Owned Check for Collapsed Editions
 * Documentation: documentation/features/watched-lists.md
 *
 * A watched series or author lists two editions of one book; dedup keeps one (the representative)
 * and the library holds the other. The watch must not request the representative, also when the
 * group is display-only and before its background persist has written the works table.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';
import type { AudibleAudiobook } from '@/lib/integrations/audible.service';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

vi.mock('@/lib/utils/logger', () => {
  const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  return { RMABLogger: { create: log, forJob: log } };
});

const SERIES = 'B0SERIES01';
const SHOWN = 'B0EDSHOWN1';
const HELD = 'B0EDHELD01';
const edition = (asin: string, extra: Partial<AudibleAudiobook> = {}): AudibleAudiobook => ({
  asin, title: 'Exoplanet', author: 'Author', narrator: 'Narrator One', durationMinutes: 600, seriesAsin: SERIES, ...extra,
});
const shown = (extra: Partial<AudibleAudiobook> = {}) =>
  edition(SHOWN, { coverArtUrl: 'https://img/shown.jpg', rating: 4.5, description: 'd', seriesPart: '1', ...extra });

const mockScrapeSeriesPage = vi.fn();
vi.mock('@/lib/integrations/audible-series', () => ({ scrapeSeriesPage: (...a: unknown[]) => mockScrapeSeriesPage(...a) }));
const mockSearchByAuthorAsin = vi.fn();
vi.mock('@/lib/integrations/audible.service', () => ({
  getAudibleService: () => ({ searchByAuthorAsin: mockSearchByAuthorAsin }),
  AUDIBLE_PAGE_SIZE: 50,
}));
vi.mock('@/lib/services/works-heal', () => ({ detachVetoedAsins: async (rows: AudibleAudiobook[]) => rows }));

// The background persist never lands, so the works table knows no siblings
const mockPersist = vi.fn(() => new Promise<void>(() => {}));
vi.mock('@/lib/services/works.service', () => ({
  persistDedupGroups: (...a: unknown[]) => mockPersist(...(a as [])),
  getSiblingAsins: vi.fn(async () => new Map()),
}));

const mockCreateRequestForUser = vi.fn();
vi.mock('@/lib/services/request-creator.service', () => ({
  createRequestForUser: (...a: unknown[]) => mockCreateRequestForUser(...a),
}));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: vi.fn().mockResolvedValue(null) }));

const USER = { id: 'user-1', plexUsername: 'testuser', deletedAt: null };

function watchSeries(rows: AudibleAudiobook[]) {
  prismaMock.watchedSeries.findMany.mockResolvedValue([
    { id: 'ws-1', userId: USER.id, seriesAsin: SERIES, seriesTitle: 'Series', user: USER },
  ]);
  prismaMock.watchedAuthor.findMany.mockResolvedValue([]);
  mockScrapeSeriesPage.mockResolvedValueOnce({ asin: SERIES, title: 'Series', bookCount: rows.length, books: rows, hasMore: false, page: 1 });
}

function watchAuthor(rows: AudibleAudiobook[]) {
  prismaMock.watchedSeries.findMany.mockResolvedValue([]);
  prismaMock.watchedAuthor.findMany.mockResolvedValue([
    { id: 'wa-1', userId: USER.id, authorAsin: 'B000AUTHOR', authorName: 'Author', newReleasesSince: null, user: USER },
  ]);
  mockSearchByAuthorAsin.mockResolvedValue({ books: rows, hasMore: false, page: 1, totalResults: rows.length });
}

async function requestedAsins(): Promise<string[]> {
  const { processWatchedLists } = await import('@/lib/services/watched-lists.service');
  await processWatchedLists();
  return mockCreateRequestForUser.mock.calls.map((c) => c[1].asin);
}

describe('watched sync: a collapsed card is owned when any merged edition is in the library', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    prismaMock.plexLibrary.findMany.mockImplementation(async (args: { where: { asin: { in: string[] } } }) =>
      args.where.asin.in.filter((a) => a === HELD).map((asin) => ({ asin })));
    mockCreateRequestForUser.mockResolvedValue({ success: true, request: {} });
    prismaMock.watchedSeries.update.mockResolvedValue({});
    prismaMock.watchedAuthor.update.mockResolvedValue({});
  });

  it('watched series, display-only group: requests nothing', async () => {
    watchSeries([edition(HELD), shown()]);
    expect(await requestedAsins()).toEqual([]);
    expect(mockPersist).toHaveBeenCalledWith([expect.objectContaining({ allAsins: [HELD, SHOWN], persistable: false })]);
  });

  it('watched series, settled group before the persist lands: requests nothing', async () => {
    watchSeries([edition(HELD, { seriesPart: '1' }), shown()]);
    expect(await requestedAsins()).toEqual([]);
    expect(mockPersist).toHaveBeenCalledWith([expect.objectContaining({ persistable: true })]);
  });

  it('watched author, display-only group: requests nothing', async () => {
    watchAuthor([edition(HELD), shown()]);
    expect(await requestedAsins()).toEqual([]);
  });

  it('cards that did not merge stay independent: the other narrator edition is still requested', async () => {
    watchSeries([edition(HELD), shown({ narrator: 'Narrator Two' })]);
    expect(await requestedAsins()).toEqual([SHOWN]);
  });

  it('a different volume is still requested', async () => {
    watchAuthor([edition(HELD, { seriesPart: '2' }), shown()]);
    expect(await requestedAsins()).toEqual([SHOWN]);
  });
});

/**
 * Component: Owned Check for Collapsed Cards in the Catalog Routes
 * Documentation: documentation/integrations/audible.md
 *
 * Local dedup collapses several editions into one card. The card is owned when any merged edition
 * is in the library, also when the group is display-only (a member without a position) and before
 * the background persist has written the works table. Cards that did not merge stay independent.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

const m = vi.hoisted(() => ({
  scrapeSeriesPage: vi.fn(),
  search: vi.fn(),
  searchByAuthorAsin: vi.fn(),
  persist: vi.fn(),
  siblings: vi.fn(),
}));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (req: unknown) => unknown) => handler({ user: { id: 'u1' } }),
  getOptionalAuthUser: async () => ({ id: 'u1' }),
}));
vi.mock('@/lib/utils/logger', () => {
  const log = () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() });
  return { RMABLogger: { create: log, forJob: log } };
});
vi.mock('@/lib/integrations/audible-series', () => ({ scrapeSeriesPage: m.scrapeSeriesPage }));
vi.mock('@/lib/integrations/audible.service', () => ({
  getAudibleService: () => ({ search: m.search, searchByAuthorAsin: m.searchByAuthorAsin }),
}));
vi.mock('@/lib/services/works-heal', () => ({ detachVetoedAsins: async (rows: unknown[]) => rows }));
// The works table knows nothing yet (persist not landed, or the group is display-only)
vi.mock('@/lib/services/works.service', () => ({
  persistDedupGroups: m.persist,
  collapseByExistingWorks: async (books: unknown[]) => books,
  getSiblingAsins: m.siblings,
}));
vi.mock('@/lib/utils/ignored-audiobooks', () => ({ annotateWithIgnoreStatus: async (books: unknown[]) => books }));
vi.mock('@/lib/services/reported-issue.service', () => ({ getOpenIssuesByAsins: async () => new Set() }));

const SERIES = 'B0SERIES01';
const SHOWN = 'B0EDSHOWN1'; // richer metadata: the representative
const HELD = 'B0EDHELD01'; // the edition the library holds
const LIBRARY = [{ asin: HELD, plexGuid: 'lib-guid-held', plexRatingKey: '7', title: 'Exoplanet', author: 'Author' }];

type Row = Record<string, unknown>;
const edition = (asin: string, extra: Row = {}): Row => ({
  asin, title: 'Exoplanet', author: 'Author', narrator: 'Narrator One', durationMinutes: 600, seriesAsin: SERIES, ...extra,
});
const shown = (extra: Row = {}) => edition(SHOWN, { coverArtUrl: 'https://img/shown.jpg', rating: 4.5, description: 'd', ...extra });

/** plexLibrary.findMany answering both query shapes the matcher uses (ASIN OR guid, ASIN in list) */
function libraryLookup(args: { where: { OR?: Array<{ asin?: string }>; asin?: { in: string[] } } }) {
  const wanted = args.where.asin?.in ?? (args.where.OR ?? []).map((c) => c.asin).filter(Boolean);
  return Promise.resolve(LIBRARY.filter((item) => wanted.includes(item.asin)));
}

const req = (path: string) => new NextRequest(`http://localhost${path}`);
const params = (asin: string) => ({ params: Promise.resolve({ asin }) });

async function view(route: 'series' | 'search' | 'author', rows: Row[]): Promise<Row[]> {
  m.scrapeSeriesPage.mockResolvedValue({ asin: SERIES, title: 'Series', books: rows, hasMore: false, page: 1 });
  m.search.mockResolvedValue({ query: 'q', results: rows, totalResults: rows.length, page: 1, hasMore: false });
  m.searchByAuthorAsin.mockResolvedValue({ books: rows, hasMore: false, page: 1, totalResults: rows.length });
  if (route === 'series') {
    const { GET } = await import('@/app/api/series/[asin]/route');
    return (await (await GET(req(`/api/series/${SERIES}`), params(SERIES))).json()).series.books;
  }
  if (route === 'search') {
    const { GET } = await import('@/app/api/audiobooks/search/route');
    return (await (await GET(req('/api/audiobooks/search?q=exoplanet'))).json()).results;
  }
  const { GET } = await import('@/app/api/authors/[asin]/books/route');
  return (await (await GET(req('/api/authors/B000AUTHOR/books?name=Author'), params('B000AUTHOR'))).json()).books;
}

describe('catalog routes: a collapsed card is owned when any merged edition is in the library', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.plexLibrary.findMany.mockImplementation(libraryLookup);
    prismaMock.audiobook.findMany.mockResolvedValue([]);
    m.persist.mockResolvedValue(undefined);
    m.siblings.mockResolvedValue(new Map());
  });

  it.each(['series', 'search', 'author'] as const)(
    '%s: display-only group (library edition has no position) shows the representative as owned',
    async (route) => {
      const cards = await view(route, [edition(HELD), shown({ seriesPart: '1' })]);

      expect(m.persist.mock.calls[0][0]).toEqual([expect.objectContaining({ allAsins: [HELD, SHOWN], persistable: false })]);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        asin: SHOWN, // displayed data stays the representative's
        coverArtUrl: 'https://img/shown.jpg',
        isAvailable: true,
        plexGuid: 'lib-guid-held', // links to the library item
      });
    }
  );

  it('series: settled group before the background persist has landed shows the card as owned', async () => {
    m.persist.mockReturnValue(new Promise(() => {})); // never lands

    const cards = await view('series', [edition(HELD, { seriesPart: '1' }), shown({ seriesPart: '1' })]);

    expect(m.persist.mock.calls[0][0]).toEqual([expect.objectContaining({ persistable: true })]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ asin: SHOWN, isAvailable: true, plexGuid: 'lib-guid-held' });
  });

  it('series: a works sibling of a merged edition is in the library, so the card is owned', async () => {
    m.siblings.mockImplementation(async (asins: string[]) =>
      new Map(asins.filter((a) => a === 'B0EDOTHER1').map((a) => [a, [HELD]])));

    const cards = await view('series', [edition('B0EDOTHER1'), shown({ seriesPart: '1' })]);

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ asin: SHOWN, isAvailable: true, plexGuid: 'lib-guid-held' });
  });

  it('series: other narrator does not merge, so the library edition never marks the other card', async () => {
    const cards = await view('series', [edition(HELD), shown({ seriesPart: '1', narrator: 'Narrator Two' })]);

    expect(cards.map((c) => [c.asin, c.isAvailable, c.plexGuid])).toEqual([
      [HELD, true, 'lib-guid-held'],
      [SHOWN, false, null],
    ]);
  });

  it('series: different volumes do not merge, so owning one volume never marks the other', async () => {
    const cards = await view('series', [edition(HELD, { seriesPart: '2' }), shown({ seriesPart: '1' })]);

    expect(cards.map((c) => [c.asin, c.isAvailable])).toEqual([
      [HELD, true],
      [SHOWN, false],
    ]);
  });
});

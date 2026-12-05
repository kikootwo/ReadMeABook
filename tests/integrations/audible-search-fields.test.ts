/**
 * Component: Audible Search Field Filter Tests
 * Documentation: documentation/integrations/audible.md#search-field-filters
 *
 * GET /api/audiobooks/search with title/author/narrator: what reaches the catalog API,
 * and when the route refuses a search.
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const clientMock = vi.hoisted(() => ({ get: vi.fn() }));
const axiosMock = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn() }));

vi.mock('@/lib/services/works-heal', () => ({ detachVetoedAsins: async (rows: unknown[]) => rows }));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({
    getAudibleRegion: async () => 'us',
    getAudibleLanguageFilter: async () => false,
  }),
}));
vi.mock('@/lib/middleware/auth', () => ({ getOptionalAuthUser: async () => null }));
vi.mock('@/lib/services/works.service', () => ({
  persistDedupGroups: async () => {},
  collapseByExistingWorks: async (books: unknown[]) => books,
}));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ enrichAudiobooksWithMatches: async (books: unknown[]) => books }));
vi.mock('@/lib/utils/ignored-audiobooks', () => ({ annotateWithIgnoreStatus: async (books: unknown[]) => books }));

import { getAudibleService } from '@/lib/integrations/audible.service';
import { GET } from '@/app/api/audiobooks/search/route';

const get = (params: string) => GET(new NextRequest(`http://localhost/api/audiobooks/search?${params}`));
const sentParams = () => clientMock.get.mock.calls[0][1].params;

beforeEach(() => {
  axiosMock.create.mockReturnValue(clientMock);
  clientMock.get.mockResolvedValue({ data: { total_results: 0, products: [] } });
  getAudibleService().forceReinitialize();
});

describe('search field filters', () => {
  it('keywords only: no field parameter is sent', async () => {
    await get('q=dune&page=1');

    expect(sentParams()).toMatchObject({ keywords: 'dune', page: 0 });
    expect(sentParams()).not.toHaveProperty('title');
    expect(sentParams()).not.toHaveProperty('author');
    expect(sentParams()).not.toHaveProperty('narrator');
  });

  it('sends each filter, trimmed, next to the keywords and keeps the page', async () => {
    await get('q=hail+mary&title=%20Project%20&author=Andy+Weir&narrator=Ray+Porter&page=2');

    expect(sentParams()).toMatchObject({
      keywords: 'hail mary',
      title: 'Project',
      author: 'Andy Weir',
      narrator: 'Ray Porter',
      page: 1,
    });
  });

  it('searches on a filter alone, without a keywords parameter', async () => {
    const res = await get('narrator=Ray+Porter&title=%20%20');

    expect(res.status).toBe(200);
    expect(sentParams()).toMatchObject({ narrator: 'Ray Porter' });
    expect(sentParams()).not.toHaveProperty('keywords');
    expect(sentParams()).not.toHaveProperty('title');
  });

  it.each([[''], ['q='], ['author=%20&narrator=']])('refuses a search with nothing to search for (%s)', async (params) => {
    const res = await get(params);

    expect(res.status).toBe(400);
    expect(clientMock.get).not.toHaveBeenCalled();
  });

  it('passes no other query parameter to the catalog', async () => {
    await get('q=dune&asins=B000000000&products_sort_by=BestSellers');

    expect(sentParams()).not.toHaveProperty('asins');
    expect(sentParams()).not.toHaveProperty('products_sort_by');
  });
});

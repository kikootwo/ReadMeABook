/**
 * Component: Audiobook Search Filter Tests (title / author / narrator)
 * Documentation: documentation/integrations/audible.md
 *
 * GET /api/audiobooks/search and search(): which parameters reach the Audible catalog request
 * for keywords, filters and both, and when the route refuses without calling Audible.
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

import { AUDIBLE_PAGE_SIZE, getAudibleService } from '@/lib/integrations/audible.service';
import { GET } from '@/app/api/audiobooks/search/route';

const call = (qs: string) => GET(new NextRequest(`http://localhost/api/audiobooks/search?${qs}`));
const catalogCalls = () => clientMock.get.mock.calls.filter((c) => c[0] === '/1.0/catalog/products');
/** Parameters of the one catalog request, without the response groups string */
const sent = () => {
  expect(catalogCalls()).toHaveLength(1);
  const { response_groups: groups, ...rest } = catalogCalls()[0][1].params;
  expect(typeof groups).toBe('string');
  return rest;
};

beforeEach(() => {
  axiosMock.create.mockReturnValue(clientMock);
  clientMock.get.mockResolvedValue({ data: { total_results: 0, products: [] } });
  getAudibleService().forceReinitialize();
});

describe('GET /api/audiobooks/search parameters sent to Audible', () => {
  it('keywords only: keywords and paging, no filter parameter', async () => {
    const res = await call('q=dune&page=1');

    expect(res.status).toBe(200);
    expect(sent()).toEqual({ keywords: 'dune', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it('filters only: each non-empty filter, trimmed, under its own name and no keywords', async () => {
    const res = await call('author=%20Brandon%20Sanderson%20&narrator=Michael+Kramer&title=%20%20&page=1');

    expect(res.status).toBe(200);
    expect(sent()).toEqual({ author: 'Brandon Sanderson', narrator: 'Michael Kramer', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it('keywords and all three filters together, on a later page', async () => {
    await call('q=hail+mary&title=Project&author=Andy+Weir&narrator=Ray+Porter&page=3');

    expect(sent()).toEqual({
      keywords: 'hail mary',
      title: 'Project',
      author: 'Andy Weir',
      narrator: 'Ray Porter',
      num_results: AUDIBLE_PAGE_SIZE,
      page: 2,
    });
  });

  it('a title filter alone is enough to search, and is also sent as the keywords', async () => {
    const res = await call('title=%20Mistborn%20');

    expect(res.status).toBe(200);
    expect(sent()).toEqual({ keywords: 'Mistborn', title: 'Mistborn', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it('title with a blank query and an author: the title becomes the keywords', async () => {
    await call('q=%20%20&title=Dune&author=Frank+Herbert');

    expect(sent()).toEqual({ keywords: 'Dune', title: 'Dune', author: 'Frank Herbert', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it('keywords and a title: the keywords are not replaced', async () => {
    await call('q=spice&title=Dune');

    expect(sent()).toEqual({ keywords: 'spice', title: 'Dune', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it.each([['author=Paolini', { author: 'Paolini' }], ['narrator=Ray+Porter', { narrator: 'Ray Porter' }]])(
    'no title (%s): no keywords are added',
    async (qs, filter) => {
      await call(qs);

      expect(sent()).toEqual({ ...filter, num_results: AUDIBLE_PAGE_SIZE, page: 0 });
    }
  );

  it('keywords are trimmed before they are sent', async () => {
    await call('q=%20dune%20');

    expect(sent()).toEqual({ keywords: 'dune', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it.each(['title', 'author', 'narrator'])('a %s over 200 characters: 400 with a message and no Audible request', async (name) => {
    const res = await call(`q=dune&${name}=${'a'.repeat(201)}`);

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('ValidationError');
    expect(body.message).toBe('Title, author and narrator are each limited to 200 characters');
    expect(clientMock.get).not.toHaveBeenCalled();
  });

  it('a filter of exactly 200 characters (plus outer spaces) is accepted', async () => {
    const res = await call(`author=%20${'a'.repeat(200)}%20`);

    expect(res.status).toBe(200);
    expect(sent()).toEqual({ author: 'a'.repeat(200), num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it('no other query parameter reaches the catalog request', async () => {
    await call(
      'q=dune&asins=B000000000&products_sort_by=BestSellers&keywords=other&num_results=1&response_groups=media&Author=X&author_asin=B0&series=x&page=1'
    );

    expect(sent()).toEqual({ keywords: 'dune', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it.each([[''], ['q='], ['page=2'], ['title=&author=%20&narrator=%20%20'], ['q=&title=%09'], ['q=%20'], ['q=%20%20&author=%20'], ['query=%09']])(
    'nothing to search for (%s): 400 and no Audible request',
    async (qs) => {
      const res = await call(qs);

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('ValidationError');
      expect(clientMock.get).not.toHaveBeenCalled();
    }
  );

  it('the response has the same keys for a filter search as for a keyword search', async () => {
    const byKeywords = await (await call('q=dune')).json();
    const byFilter = await (await call('author=Frank+Herbert')).json();

    expect(Object.keys(byFilter).sort()).toEqual(Object.keys(byKeywords).sort());
    expect(byFilter.success).toBe(true);
  });
});

describe('search() filters option', () => {
  it('without the option, the request is keywords and paging only', async () => {
    await getAudibleService().search('six of crows', 2);

    expect(sent()).toEqual({ keywords: 'six of crows', num_results: AUDIBLE_PAGE_SIZE, page: 1 });
  });

  it('passes only title, author and narrator, whatever else the filters object holds', async () => {
    const filters = { author: 'Leigh Bardugo', asins: 'B000000000', keywords: 'other' } as Record<string, string>;
    await getAudibleService().search('', 1, { filters });

    expect(sent()).toEqual({ author: 'Leigh Bardugo', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });

  it('with no keywords, a title filter is also sent as the keywords', async () => {
    await getAudibleService().search('', 1, { filters: { title: 'Dune', narrator: 'Scott Brick' } });

    expect(sent()).toEqual({ keywords: 'Dune', title: 'Dune', narrator: 'Scott Brick', num_results: AUDIBLE_PAGE_SIZE, page: 0 });
  });
});

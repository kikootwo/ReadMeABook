/**
 * Component: Audiobooks Search Torrents API Route Tests
 * Documentation: documentation/testing.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultReleaseLanguage, RELEASE_LANGUAGE_KEY } from '@/lib/utils/release-language-settings';
import type { SearchStats } from '@/lib/utils/indexer-search-failures';

let authRequest: any;

const requireAuthMock = vi.hoisted(() => vi.fn());
const configServiceMock = vi.hoisted(() => ({
  get: vi.fn(),
  getAudibleRegion: vi.fn().mockResolvedValue('us'),
}));
const prowlarrMock = vi.hoisted(() => ({
  search: vi.fn(),
  searchWithVariations: vi.fn(),
}));
const rankTorrentsMock = vi.hoisted(() => vi.fn());
const groupIndexersMock = vi.hoisted(() => vi.fn());
const groupDescriptionMock = vi.hoisted(() => vi.fn(() => 'Group'));

vi.mock('@/lib/db', () => ({
  prisma: {},
}));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: requireAuthMock,
}));

vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => configServiceMock,
}));

vi.mock('@/lib/integrations/prowlarr.service', () => ({
  getProwlarrService: async () => prowlarrMock,
}));

vi.mock('@/lib/utils/ranking-algorithm', () => ({
  rankTorrents: rankTorrentsMock,
}));

vi.mock('@/lib/utils/indexer-grouping', () => ({
  groupIndexersByCategories: groupIndexersMock,
  getGroupDescription: groupDescriptionMock,
}));


// Prowlarr connection used by the download-URL guard and key stripping
vi.mock('@/lib/integrations/prowlarr-connection', () => ({
  getProwlarrConnection: async () => ({
    baseUrl: 'http://prowlarr:9696',
    apiKey: 'test-prowlarr-key',
    base: { origin: 'http://prowlarr:9696', protocol: 'http:', hostname: 'prowlarr', host: 'prowlarr:9696', port: '9696', defaultPort: false, userinfo: '', basePath: '' },
  }),
}));


// Interactive search permission is covered by tests/api/interactive-search-access.test.ts
vi.mock('@/lib/middleware/interactive-search-access', () => ({
  denyWithoutInteractiveSearchAccess: async () => null,
}));

describe('Audiobooks search torrents route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configServiceMock.getAudibleRegion.mockResolvedValue('us');
    authRequest = {
      user: { id: 'user-1', role: 'user' },
      json: vi.fn(),
    };
    requireAuthMock.mockImplementation((_req: any, handler: any) => handler(authRequest));
  });

  it('returns error when no indexers are configured', async () => {
    authRequest.json.mockResolvedValue({ title: 'Title', author: 'Author' });
    configServiceMock.get.mockResolvedValueOnce(null);

    const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
    const response = await POST({} as any);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe('ConfigError');
  });

  it('returns ranked results with rank order', async () => {
    authRequest.json.mockResolvedValue({ title: 'Title', author: 'Author' });
    configServiceMock.get
      .mockResolvedValueOnce(JSON.stringify([{ id: 1, name: 'Indexer', protocol: 'torrent', priority: 10 }]))
      .mockResolvedValueOnce(null);

    groupIndexersMock.mockReturnValue({ groups: [{ categories: [1], indexerIds: [1] }], skippedIndexers: [] });
    prowlarrMock.searchWithVariations.mockResolvedValue([{ title: 'Result', size: 100, indexer: 'Indexer', indexerId: 1 }]);
    rankTorrentsMock.mockReturnValue([
      {
        title: 'Result',
        size: 100,
        indexer: 'Indexer',
        indexerId: 1,
        score: 50,
        breakdown: { matchScore: 50, formatScore: 0, sizeScore: 0, seederScore: 0, notes: [] },
        bonusPoints: 0,
        bonusModifiers: [],
        finalScore: 50,
      },
    ]);

    const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
    const response = await POST({} as any);
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(payload.results[0].rank).toBe(1);
    expect(rankTorrentsMock).toHaveBeenCalled();
    // Interactive search shows undersized and Audible DRM releases too: only automatic search drops them
    expect(rankTorrentsMock.mock.calls[0][2]).not.toHaveProperty('minMBPerMinute');
    expect(rankTorrentsMock.mock.calls[0][2]).not.toHaveProperty('rejectDrm');
  });

  it.each([[false, true], [true, false], [true, true]])(
    'keeps manual results with enabled=%s and indicators=%s', async (enabled, showIndicators) => {
      authRequest.json.mockResolvedValue({ title: 'Dune', author: 'Frank Herbert' });
      configServiceMock.get.mockImplementation(async key => {
        if (key === 'prowlarr_indexers') return JSON.stringify([{ id: 1, name: 'Test' }]);
        if (key === RELEASE_LANGUAGE_KEY) return JSON.stringify({ ...defaultReleaseLanguage, enabled, showIndicators });
        return null;
      });
      groupIndexersMock.mockReturnValue({ groups: [{ categories: [3030], indexerIds: [1] }], skippedIndexers: [] });
      const result = {
        title: 'Dune.Unge.kuerzt', indexer: 'Test', size: 100 * 1024 ** 2, score: 80, finalScore: 80,
        breakdown: { matchScore: 50, formatScore: 10, sizeScore: 10, seederScore: 10, notes: [] },
        bonusPoints: 0, bonusModifiers: [],
      };
      prowlarrMock.searchWithVariations.mockResolvedValue([result]);
      rankTorrentsMock.mockReturnValue([result]);
      const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
      const { results } = await (await POST(authRequest)).json();
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ ...result, rank: 1 });
      if (enabled && showIndicators) {
        expect(results[0].languageHint).toMatchObject({ language: 'de', excluded: true, confidence: 'high' });
      } else {
        expect(results[0]).not.toHaveProperty('languageHint');
      }
    }
  );

  it('ranks all candidates before returning the top 100 with truncation metadata', async () => {
    authRequest.json.mockResolvedValue({ title: 'Title', author: 'Author' });
    configServiceMock.get
      .mockResolvedValueOnce(JSON.stringify([{ id: 1, name: 'Indexer', protocol: 'torrent', priority: 10 }]))
      .mockResolvedValueOnce(null);
    groupIndexersMock.mockReturnValue({ groups: [{ categories: [3030], indexerIds: [1] }], skippedIndexers: [] });

    const candidates = Array.from({ length: 101 }, (_, index) => ({
      title: index === 100 ? 'Best result' : `Result ${index}`,
      size: 100,
      indexer: 'Indexer',
      indexerId: 1,
    }));
    const rankedCandidates = [candidates[100], ...candidates.slice(0, 100)].map((result, index) => ({
      ...result,
      score: 100 - index,
      breakdown: { matchScore: 50, formatScore: 0, sizeScore: 0, seederScore: 0, notes: [] },
      bonusPoints: 0,
      bonusModifiers: [],
      finalScore: 100 - index,
    }));
    prowlarrMock.searchWithVariations.mockResolvedValue(candidates);
    rankTorrentsMock.mockReturnValue(rankedCandidates);

    const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
    const response = await POST({} as any);
    const payload = await response.json();

    expect(rankTorrentsMock.mock.calls[0][0]).toHaveLength(101);
    expect(prowlarrMock.searchWithVariations).toHaveBeenCalledWith('Title', 'Author', {
      categories: [3030],
      indexerIds: [1],
    }, { exactTitle: false }, expect.any(Object));
    expect(payload.results).toHaveLength(100);
    expect(payload.results[0]).toEqual(expect.objectContaining({ title: 'Best result', rank: 1 }));
    expect(payload.truncated).toBe(true);
    expect(payload.rawCount).toBe(101);
  });

  it('sends a title the user edited as given, with no fallback queries (#316)', async () => {
    authRequest.json.mockResolvedValue({ title: 'Custom Title', author: 'Author', exactTitle: true });
    configServiceMock.get
      .mockResolvedValueOnce(JSON.stringify([{ id: 1, name: 'Indexer', protocol: 'torrent', priority: 10 }]))
      .mockResolvedValueOnce(null);
    groupIndexersMock.mockReturnValue({ groups: [{ categories: [3030], indexerIds: [1] }], skippedIndexers: [] });
    prowlarrMock.searchWithVariations.mockResolvedValue([]);

    const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
    await POST({} as never);

    expect(prowlarrMock.searchWithVariations).toHaveBeenCalledWith('Custom Title', 'Author', {
      categories: [3030],
      indexerIds: [1],
    }, { exactTitle: true }, expect.any(Object));
  });

  it('carries the failure count when indexer searches failed, not a bare "nothing found" (#522)', async () => {
    authRequest.json.mockResolvedValue({ title: 'Title', author: 'Author' });
    configServiceMock.get
      .mockResolvedValueOnce(JSON.stringify([{ id: 1, name: 'Indexer', protocol: 'torrent', priority: 10 }]))
      .mockResolvedValueOnce(null);
    groupIndexersMock.mockReturnValue({ groups: [{ categories: [3030], indexerIds: [1] }], skippedIndexers: [] });
    prowlarrMock.searchWithVariations.mockImplementation(async (_t: string, _a: string, _f: unknown, _o: unknown, stats: SearchStats) => {
      stats.queriesSent += 2;
      stats.queriesFailed += 2;
      stats.failures.push(
        { query: 'Title Author', message: 'Request failed with status code 400' },
        { query: 'Title', message: 'Request failed with status code 400' },
      );
      return [];
    });

    const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
    const payload = await (await POST({} as never)).json();

    expect(payload.results).toEqual([]);
    expect(payload.searchFailures).toEqual({ failed: 2, total: 2, errors: ['Request failed with status code 400'] });
    expect(JSON.stringify(payload)).not.toContain('test-prowlarr-key');
  });

  it('has no failure count when every search answered', async () => {
    authRequest.json.mockResolvedValue({ title: 'Title', author: 'Author' });
    configServiceMock.get
      .mockResolvedValueOnce(JSON.stringify([{ id: 1, name: 'Indexer', protocol: 'torrent', priority: 10 }]))
      .mockResolvedValueOnce(null);
    groupIndexersMock.mockReturnValue({ groups: [{ categories: [3030], indexerIds: [1] }], skippedIndexers: [] });
    prowlarrMock.searchWithVariations.mockResolvedValue([]);

    const { POST } = await import('@/app/api/audiobooks/search-torrents/route');
    const payload = await (await POST({} as never)).json();

    expect(payload).not.toHaveProperty('searchFailures');
  });
});

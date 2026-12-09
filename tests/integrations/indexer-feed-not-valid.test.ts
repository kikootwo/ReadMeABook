/**
 * Component: A reply that is not a valid feed (Newznab search and RSS, Prowlarr RSS, Test Connection)
 * Documentation: documentation/phase3/newznab.md
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RMABLogger } from '@/lib/utils/logger';

const clientMock = vi.hoisted(() => ({ get: vi.fn(), interceptors: { request: { use: vi.fn() } } }));
const axiosMock = vi.hoisted(() => ({
  create: vi.fn(() => clientMock),
  get: vi.fn(),
  isAxiosError: (error: unknown) => !!(error as { isAxiosError?: boolean } | null)?.isAxiosError,
}));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => ({ get: async () => null }) }));
vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => ({ hasClientForProtocol: vi.fn(async () => true) }),
}));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, handler: (r: unknown) => unknown) => handler(req),
  requireAdmin: (_req: unknown, handler: () => unknown) => handler(),
  requireSetupIncomplete: (req: unknown, handler: (r: unknown) => unknown) => handler(req),
}));

import { ProwlarrService } from '@/lib/integrations/prowlarr.service';
import { detectIndexerServer } from '@/lib/integrations/indexer-server-detect';
import { newSearchStats, searchErrorMessage } from '@/lib/utils/indexer-search-failures';
import { CAPS, httpError, reply } from '../fixtures/newznab-feeds';

const URL = 'http://hydra.test:5076';
const KEY = 'key-feed-4821';
const MARKER = 'reply-marker-q7';
/** A feed cut off part way through an item */
const CUT_FEED =
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>${MARKER} Book</title>` +
  `<link>http://hydra.test:5076/api?t=get&amp;id=${MARKER}&amp;apikey=${KEY}</link>` +
  `<enclosure url="http://hydra.test:5076/api?t=get&amp;id=abc&amp;apikey=${KEY}"`;

/** Caps answers; every search gets the cut-off feed */
function newznabServer() {
  axiosMock.get.mockImplementation(async (_url: string, options: { params?: { t?: string } }) =>
    reply(options?.params?.t === 'caps' ? CAPS : CUT_FEED)
  );
}

function expectNoReplyText(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const fragment of [KEY, MARKER, 'enclosure', '</link>']) expect(text).not.toContain(fragment);
}

const logged: unknown[][] = [];

describe('A reply that is not a valid feed', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
    logged.length = 0;
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(RMABLogger.prototype, level).mockImplementation(function (...args: unknown[]) {
        logged.push(args);
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('fails a Newznab search with a fixed message, in the error, the search failures and the logs', async () => {
    newznabServer();
    const service = new ProwlarrService(URL, KEY, 'newznab');

    const error = await service.search('Book').catch((e: Error) => e);
    const stats = newSearchStats();
    expect(await service.searchWithVariations('Book', 'Author', undefined, {}, stats)).toEqual([]);

    expect((error as Error).message).toBe('Indexer search failed: Test Hydra sent a reply that is not a valid feed');
    expect(stats.queriesFailed).toBeGreaterThan(0);
    expect(stats.failures[0].message).toBe('Test Hydra sent a reply that is not a valid feed');
    expectNoReplyText((error as Error).message);
    expectNoReplyText(searchErrorMessage(error));
    expectNoReplyText(stats.failures);
    expect(logged.length).toBeGreaterThan(0);
    expectNoReplyText(logged);
  });

  it('fails Newznab RSS with a fixed message, and logs none of the reply', async () => {
    newznabServer();
    const service = new ProwlarrService(URL, KEY, 'newznab');

    const error = await service.getRssFeed(1).catch((e: Error) => e);
    expect(await service.getAllRssFeeds([1])).toEqual([]);

    expect((error as Error).message).toBe('Failed to get RSS feed: Test Hydra sent a reply that is not a valid feed');
    expect(logged.length).toBeGreaterThan(0);
    expectNoReplyText(logged);
  });

  it('fails Prowlarr RSS with a fixed message, and logs none of the reply', async () => {
    axiosMock.get.mockResolvedValue(reply(CUT_FEED));
    const service = new ProwlarrService('http://prowlarr.test:9696', KEY);

    const error = await service.getRssFeed(4).catch((e: Error) => e);
    expect(await service.getAllRssFeeds([4])).toEqual([]);

    expect((error as Error).message).toBe('Failed to get RSS feed: The reply is not a valid feed');
    expect(logged.length).toBeGreaterThan(0);
    expectNoReplyText(logged);
  });

  it('leaves the type unconfirmed at save, and logs none of the reply', async () => {
    clientMock.get.mockRejectedValue(httpError(404));
    newznabServer();

    expect(await detectIndexerServer(URL, KEY)).toEqual({ serverType: null, answered: true });
    expect(logged.length).toBeGreaterThan(0);
    expectNoReplyText(logged);
  });

  it.each([
    ['admin settings', '@/app/api/admin/settings/test-prowlarr/route'],
    ['setup wizard', '@/app/api/setup/test-prowlarr/route'],
  ])('answers Test Connection (%s) with a fixed message', async (_name, route) => {
    clientMock.get.mockRejectedValue(httpError(404));
    newznabServer();
    const { POST } = await import(route);

    const response = await POST({ json: async () => ({ url: URL, apiKey: KEY }) } as never);
    const payload = await response.json();

    expect(response.status).toBe(500);
    expect(payload).toEqual({ success: false, error: 'Test Hydra sent a reply that is not a valid feed' });
    expectNoReplyText(payload);
    expectNoReplyText(logged);
  });
});

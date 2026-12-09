/**
 * Component: ProwlarrService on a Newznab install (and no probing on a Prowlarr install)
 * Documentation: documentation/phase3/newznab.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const clientMock = vi.hoisted(() => ({ get: vi.fn(), interceptors: { request: { use: vi.fn() } } }));
const axiosMock = vi.hoisted(() => ({
  create: vi.fn(() => clientMock),
  get: vi.fn(),
  isAxiosError: (error: unknown) => !!(error as { isAxiosError?: boolean } | null)?.isAxiosError,
}));
const managerMock = vi.hoisted(() => ({ hasClientForProtocol: vi.fn() }));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => ({ get: vi.fn() }) }));
vi.mock('@/lib/services/download-client-manager.service', () => ({ getDownloadClientManager: () => managerMock }));

import { ProwlarrService } from '@/lib/integrations/prowlarr.service';
import { CAPS, ITEM, KEY, feedXml, httpError, noAnswerError, reply } from '../fixtures/newznab-feeds';

const URL = 'http://hydra.test:5076';
const newznab = () => new ProwlarrService(URL, KEY, 'newznab');
const capsCalls = () => axiosMock.get.mock.calls.filter(([, options]) => options?.params?.t === 'caps').length;
const ITEM_TWO = ITEM.replace(/123456789012345678901/g, '22').replace('Author - Book [M4B]', 'Author - Book Two');

describe('ProwlarrService (Newznab server)', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
    managerMock.hasClientForProtocol.mockReset();
    managerMock.hasClientForProtocol.mockImplementation(async (protocol: string) => protocol === 'usenet');
  });

  it('searches the Newznab server and never calls the Prowlarr API', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM + ITEM_TWO)));
    const results = await newznab().search('book', { maxResults: 1 });
    expect(results).toHaveLength(1);
    expect(results[0].downloadUrl).toBe('http://hydra.test:5076/api?t=get&id=123456789012345678901');
    expect(clientMock.get).not.toHaveBeenCalled();
    expect(axiosMock.get.mock.calls.every(([url]) => url === 'http://hydra.test:5076/api')).toBe(true);
  });

  it('applies the protocol filter: no Usenet client means no results', async () => {
    managerMock.hasClientForProtocol.mockImplementation(async (protocol: string) => protocol === 'torrent');
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    expect(await newznab().search('book')).toEqual([]);
  });

  it('sends nothing for a search limited to other indexer ids', async () => {
    expect(await newznab().search('book', { indexerIds: [2, 3] })).toEqual([]);
    expect(axiosMock.get).not.toHaveBeenCalled();
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    expect(await newznab().search('book', { indexerIds: [1] })).toHaveLength(1);
  });

  it('words a failed search without Prowlarr', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply('<error code="300" description="No such function" />'));
    const error = await newznab().search('book').catch((e) => e);
    expect(error.message).toBe('Indexer search failed: Test Hydra: No such function');
    expect(error.message).not.toMatch(/prowlarr/i);
  });

  it('reads RSS for indexer 1 only, without a query', async () => {
    expect(await newznab().getRssFeed(2)).toEqual([]);
    expect(axiosMock.get).not.toHaveBeenCalled();
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    const results = await newznab().getRssFeed(1);
    expect(results).toHaveLength(1);
    expect(axiosMock.get.mock.calls[1][1].params).toEqual({ t: 'search', cat: '3030', limit: 100, extended: 1, apikey: KEY });
    expect(axiosMock.get.mock.calls[1][1].timeout).toBe(60000); // as Prowlarr RSS
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockRejectedValueOnce(httpError(500));
    await expect(newznab().getRssFeed(1)).rejects.toThrow('Failed to get RSS feed: HTTP 500');
  });

  it('has no indexer statistics and sends nothing for them', async () => {
    await expect(newznab().getStats()).rejects.toThrow('Indexer statistics are not available for a Newznab server');
    expect(clientMock.get).not.toHaveBeenCalled();
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it('lists the one indexer and tests the connection with caps', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
    expect((await newznab().getIndexers()).map((i) => i.id)).toEqual([1]);
    axiosMock.get.mockResolvedValueOnce(reply(CAPS));
    expect(await newznab().testConnection()).toBe(true);
    expect(clientMock.get).not.toHaveBeenCalled();
  });
});

describe('ProwlarrService (Prowlarr install)', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
  });

  it('keeps the Prowlarr error text on an outage and never asks caps', async () => {
    clientMock.get.mockRejectedValueOnce(noAnswerError('ECONNREFUSED'));
    await expect(new ProwlarrService(URL, KEY).search('book')).rejects.toThrow(/^Failed to search Prowlarr: /);
    clientMock.get.mockRejectedValueOnce(httpError(500));
    await expect(new ProwlarrService(URL, KEY).search('book')).rejects.toThrow('Failed to search Prowlarr: Request failed with status code 500');
    clientMock.get.mockRejectedValueOnce(httpError(500));
    await expect(new ProwlarrService(URL, KEY).getIndexers()).rejects.toThrow('Failed to get indexers from Prowlarr');
    expect(capsCalls()).toBe(0);
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it('refuses an indexer reply that is not a list, with the same message', async () => {
    clientMock.get.mockResolvedValueOnce({ data: { message: 'not a list' } });
    await expect(new ProwlarrService(URL, KEY).getIndexers()).rejects.toThrow('Failed to get indexers from Prowlarr');
  });
});

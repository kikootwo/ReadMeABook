/**
 * Component: Prowlarr Requests Follow Redirects Only On The Configured Server
 * Documentation: documentation/phase3/prowlarr.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SOURCE_REDIRECT_HOPS } from '@/lib/constants/download-source';

const BASE = 'http://prowlarr.test:9696';
const KEY = 'test-key';
const logged = vi.hoisted(() => [] as string[]);
const clientMock = vi.hoisted(() => ({ get: vi.fn(), interceptors: { request: { use: vi.fn() } } }));
const axiosMock = vi.hoisted(() => ({
  create: vi.fn(() => clientMock),
  get: vi.fn(),
  isAxiosError: (error: unknown) => !!(error as { isAxiosError?: boolean } | null)?.isAxiosError,
}));

vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: async () => ({ get: async () => null }) }));
vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => ({ hasClientForProtocol: async () => true }),
}));
vi.mock('@/lib/utils/logger', () => {
  const record = (...args: unknown[]) => { logged.push(JSON.stringify(args)); };
  return { RMABLogger: { create: () => ({ info: record, debug: record, warn: record, error: record }) } };
});

import { ProwlarrIndexerListError, ProwlarrService } from '@/lib/integrations/prowlarr.service';

/** What axios rejects with on a 3xx when it does not follow redirects itself */
const redirect = (status: number, location: string) => Object.assign(new Error(`Request failed with status code ${status}`), {
  isAxiosError: true,
  response: { status, headers: { location } },
});

const RESULT = { guid: 'g1', indexer: 'I', title: 'Book', size: 1, publishDate: '2024-01-01T00:00:00.000Z', downloadUrl: 'magnet:?xt=urn:btih:abc', protocol: 'torrent' };

interface Case {
  name: string;
  path: string;
  data: unknown;
  run: (service: ProwlarrService) => Promise<unknown>;
  /** What the caller returns on success / does on a failed request today */
  ok: (outcome: unknown) => void;
  failed: (run: Promise<unknown>) => Promise<void>;
}

const CASES: Case[] = [
  {
    name: 'search', path: '/search', data: [RESULT],
    run: (s) => s.search('Book'),
    ok: (outcome) => expect((outcome as Array<{ guid: string }>).map((r) => r.guid)).toEqual(['g1']),
    failed: (run) => expect(run).rejects.toThrow('Failed to search Prowlarr'),
  },
  {
    name: 'indexer list', path: '/indexer', data: [{ id: 1, name: 'A' }],
    run: (s) => s.getIndexers(),
    ok: (outcome) => expect(outcome).toEqual([{ id: 1, name: 'A' }]),
    failed: (run) => expect(run).rejects.toBeInstanceOf(ProwlarrIndexerListError),
  },
  {
    name: 'health', path: '/health', data: [],
    run: (s) => s.testConnection(),
    ok: (outcome) => expect(outcome).toBe(true),
    failed: async (run) => expect(await run).toBe(false),
  },
  {
    name: 'indexer stats', path: '/indexerstats', data: { indexers: [] },
    run: (s) => s.getStats(),
    ok: (outcome) => expect(outcome).toEqual({ indexers: [] }),
    failed: (run) => expect(run).rejects.toThrow('Failed to get indexer statistics'),
  },
];

describe('Prowlarr API requests: redirects', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
    logged.length = 0;
  });

  describe.each(CASES)('$name', ({ path, data, run, ok, failed }) => {
    it('never lets axios follow a redirect itself, and sends nothing to another host', async () => {
      clientMock.get.mockRejectedValueOnce(redirect(302, `http://other.test/api/v1${path}`)).mockResolvedValue({ data });
      await failed(run(new ProwlarrService(BASE, KEY)));
      expect(clientMock.get).toHaveBeenCalledTimes(1);
      expect(clientMock.get.mock.calls[0][0]).toBe(path);
      expect(clientMock.get.mock.calls[0][1]).toMatchObject({ maxRedirects: 0 });
      expect(JSON.stringify(clientMock.get.mock.calls)).not.toContain('other.test');
    });

    it('follows a redirect on the configured server (a base path, then http to https) and returns the same result', async () => {
      clientMock.get
        .mockRejectedValueOnce(redirect(301, `/prowlarr/api/v1${path}`))
        .mockRejectedValueOnce(redirect(308, `https://prowlarr.test/prowlarr/api/v1${path}`))
        .mockResolvedValueOnce({ data });
      ok(await run(new ProwlarrService(BASE, KEY)));
      expect(clientMock.get.mock.calls.map(([url]) => url)).toEqual([
        path,
        `${BASE}/prowlarr/api/v1${path}`,
        `https://prowlarr.test/prowlarr/api/v1${path}`,
      ]);
      expect(clientMock.get.mock.calls.every(([, config]) => config.maxRedirects === 0)).toBe(true);
    });

    it(`stops after ${MAX_SOURCE_REDIRECT_HOPS} redirects on the configured server`, async () => {
      clientMock.get.mockRejectedValue(redirect(302, `${BASE}/api/v1${path}`));
      await failed(run(new ProwlarrService(BASE, KEY)));
      expect(clientMock.get).toHaveBeenCalledTimes(MAX_SOURCE_REDIRECT_HOPS + 1);
    });

    it('does not follow a redirect to another port of the same host', async () => {
      clientMock.get.mockRejectedValueOnce(redirect(302, `http://prowlarr.test:9697/api/v1${path}`)).mockResolvedValue({ data });
      await failed(run(new ProwlarrService(BASE, KEY)));
      expect(clientMock.get).toHaveBeenCalledTimes(1);
      expect(clientMock.get.mock.calls[0][1]).toMatchObject({ maxRedirects: 0 });
    });
  });

  it('keeps the search query on a same-server redirect, without sending the parameters twice', async () => {
    const moved = `${BASE}/prowlarr/api/v1/search?query=Book&type=search&limit=100&extended=1&categories=3030`;
    clientMock.get.mockRejectedValueOnce(redirect(301, moved)).mockResolvedValueOnce({ data: [RESULT] });
    const results = await new ProwlarrService(BASE, KEY).search('Book');
    expect(results).toHaveLength(1);
    const [[firstUrl, first], [secondUrl, second]] = clientMock.get.mock.calls;
    expect(firstUrl).toBe('/search');
    expect(first).toMatchObject({ params: { query: 'Book', type: 'search' }, timeout: 180000, maxRedirects: 0 });
    expect(secondUrl).toBe(moved);
    expect(second.params).toBeUndefined();
    expect(second).toMatchObject({ timeout: 180000, maxRedirects: 0 });
  });

  it('logs one warning that names both hosts, never the key or the query', async () => {
    clientMock.get.mockRejectedValueOnce(redirect(302, 'https://other.test/api/v1/health?page=2'));
    expect(await new ProwlarrService(BASE, KEY).testConnection()).toBe(false);
    const warnings = logged.filter((line) => line.includes('other.test'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(BASE);
    expect(warnings[0]).toContain('https://other.test');
    const text = logged.join('\n');
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('page=2');
  });
});

describe('Prowlarr RSS request (key in the query): redirects', () => {
  beforeEach(() => {
    axiosMock.get.mockReset();
    logged.length = 0;
  });

  it('does not follow a redirect to another host', async () => {
    axiosMock.get.mockRejectedValueOnce(redirect(302, 'http://other.test/1/api')).mockResolvedValue({ data: '<rss><channel></channel></rss>' });
    await expect(new ProwlarrService(BASE, KEY).getRssFeed(1)).rejects.toThrow('Failed to get RSS feed');
    expect(axiosMock.get).toHaveBeenCalledTimes(1);
    expect(axiosMock.get.mock.calls[0][1]).toMatchObject({ maxRedirects: 0, params: { apikey: KEY } });
  });

  it('follows a redirect on the configured server to the address it names', async () => {
    const moved = 'https://prowlarr.test/1/api?t=search&cat=3030';
    axiosMock.get.mockRejectedValueOnce(redirect(301, moved)).mockResolvedValueOnce({ data: '<rss><channel></channel></rss>' });
    expect(await new ProwlarrService(BASE, KEY).getRssFeed(1)).toEqual([]);
    const [[firstUrl], [secondUrl, second]] = axiosMock.get.mock.calls;
    expect(firstUrl).toBe(`${BASE}/1/api`);
    expect(secondUrl).toBe(moved);
    expect(second).toMatchObject({ maxRedirects: 0, responseType: 'text' });
    expect(second.params).toBeUndefined();
  });

  it('after a same-server redirect that keeps the query, sends nothing to another host and logs neither the key nor a query', async () => {
    const moved = `https://prowlarr.test/1/api?apikey=${KEY}&t=search&cat=3030`;
    axiosMock.get
      .mockRejectedValueOnce(redirect(301, moved))
      .mockRejectedValueOnce(redirect(302, `http://other.test/1/api?apikey=${KEY}&t=search&cat=3030`))
      .mockResolvedValue({ data: '<rss><channel></channel></rss>' });
    await expect(new ProwlarrService(BASE, KEY).getRssFeed(1)).rejects.toThrow('Failed to get RSS feed');
    expect(axiosMock.get.mock.calls.map(([url]) => url)).toEqual([`${BASE}/1/api`, moved]);
    expect(logged.some((line) => line.includes('other.test'))).toBe(true);
    const text = logged.join('\n');
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('apikey');
    expect(text).not.toContain('t=search');
    expect(text).not.toContain('?');
  });
});

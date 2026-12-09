/**
 * Component: Indexer Server Detection Tests
 * Documentation: documentation/phase3/newznab.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const clientMock = vi.hoisted(() => ({ get: vi.fn(), interceptors: { request: { use: vi.fn() } } }));
const axiosMock = vi.hoisted(() => ({
  create: vi.fn(() => clientMock),
  get: vi.fn(),
  isAxiosError: (error: unknown) => !!(error as { isAxiosError?: boolean } | null)?.isAxiosError,
}));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));

import { detectIndexerServer, testIndexerServer } from '@/lib/integrations/indexer-server-detect';
import { CAPS, KEY, feedXml, httpError, noAnswerError, reply } from '../fixtures/newznab-feeds';

const URL = 'http://hydra.test:5076';
const capsCalls = () => axiosMock.get.mock.calls.filter(([, options]) => options?.params?.t === 'caps').length;

describe('testIndexerServer', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
  });

  it('reports Prowlarr when Prowlarr lists its indexers, with its usual timeout, and never asks caps', async () => {
    clientMock.get.mockResolvedValueOnce({ data: [{ id: 3, name: 'A', enable: true, protocol: 'usenet' }] });
    const result = await testIndexerServer(URL, KEY);
    expect(result).toEqual({ serverType: 'prowlarr', indexers: [{ id: 3, name: 'A', enable: true, protocol: 'usenet' }] });
    expect(clientMock.get).toHaveBeenCalledWith('/indexer', { maxRedirects: 0 });
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it('shows the original Prowlarr error when Prowlarr refuses the key and /api is not a Newznab server', async () => {
    clientMock.get.mockRejectedValueOnce(httpError(401));
    axiosMock.get.mockRejectedValueOnce(httpError(404));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Failed to get indexers from Prowlarr');
    axiosMock.get.mockReset();
    clientMock.get.mockRejectedValueOnce(httpError(401));
    axiosMock.get.mockResolvedValueOnce(reply('<html><body>Prowlarr</body></html>'));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Failed to get indexers from Prowlarr');
    expect(capsCalls()).toBe(1);
  });

  it('asks nothing more when the address does not answer at all', async () => {
    clientMock.get.mockRejectedValueOnce(noAnswerError('ECONNREFUSED'));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Failed to get indexers from Prowlarr');
    clientMock.get.mockRejectedValueOnce(noAnswerError('ETIMEDOUT'));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Failed to get indexers from Prowlarr');
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it('reports a Newznab server after a 404 or a non-list reply, caps and an accepted key', async () => {
    for (const prowlarrReply of [() => clientMock.get.mockRejectedValueOnce(httpError(404)), () => clientMock.get.mockResolvedValueOnce({ data: '<html/>' })]) {
      axiosMock.get.mockReset();
      prowlarrReply();
      axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
      const result = await testIndexerServer(URL, KEY);
      expect(result.serverType).toBe('newznab');
      expect(result.serverName).toBe('Test Hydra');
      expect(result.indexers).toEqual([
        { id: 1, name: 'Test Hydra', enable: true, protocol: 'usenet', priority: 25, capabilities: { supportsRss: true } },
      ]);
      expect(capsCalls()).toBe(1);
    }
  });

  it('does not send the key to another host during detection: a redirect elsewhere counts as not Prowlarr', async () => {
    clientMock.get.mockRejectedValueOnce(httpError(301, { response: { status: 301, headers: { location: 'http://other.test/api/v1/indexer' } } }));
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
    expect((await testIndexerServer(URL, KEY)).serverType).toBe('newznab');
    expect(clientMock.get).toHaveBeenCalledTimes(1);
    expect(clientMock.get.mock.calls[0][1]).toMatchObject({ maxRedirects: 0 }); // never followed automatically
    expect(JSON.stringify(clientMock.get.mock.calls)).not.toContain('other.test');
    expect(axiosMock.get.mock.calls.every(([url]) => url === 'http://hydra.test:5076/api')).toBe(true);
  });

  it('follows a redirect that stays on the configured server (same port, or http to https), and no further', async () => {
    clientMock.get
      .mockRejectedValueOnce(httpError(301, { response: { status: 301, headers: { location: 'https://hydra.test/api/v1/indexer' } } }))
      .mockRejectedValueOnce(httpError(302, { response: { status: 302, headers: { location: '/v2/indexer' } } }))
      .mockResolvedValueOnce({ data: [{ id: 3, name: 'A', enable: true, protocol: 'usenet' }] });
    expect((await testIndexerServer(URL, KEY)).serverType).toBe('prowlarr');
    expect(clientMock.get.mock.calls.map(([url]) => url)).toEqual(['/indexer', 'https://hydra.test/api/v1/indexer', 'https://hydra.test/v2/indexer']);
    expect(clientMock.get.mock.calls.every(([, options]) => options.maxRedirects === 0)).toBe(true);

    clientMock.get.mockReset();
    axiosMock.get.mockReset();
    clientMock.get
      .mockRejectedValueOnce(httpError(302, { response: { status: 302, headers: { location: 'http://hydra.test:5077/api/v1/indexer' } } }));
    axiosMock.get.mockRejectedValueOnce(httpError(404));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Failed to get indexers from Prowlarr');
    expect(clientMock.get).toHaveBeenCalledTimes(1);
  });

  it('shows a caps redirect as it is', async () => {
    clientMock.get.mockRejectedValueOnce(httpError(404));
    axiosMock.get.mockRejectedValueOnce(httpError(301, { response: { status: 301, headers: { location: 'https://hydra.test/api' } } }));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('the server redirected; enter the final address');
  });

  it('shows the Newznab server description when caps answers but the key is refused', async () => {
    clientMock.get.mockRejectedValueOnce(httpError(404));
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply('<error code="100" description="Incorrect user credentials" />'));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Test Hydra: Incorrect user credentials');
  });
});

describe('detectIndexerServer', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
  });

  it('tells no answer from an answer that could not be confirmed', async () => {
    clientMock.get.mockRejectedValueOnce(noAnswerError('ECONNREFUSED'));
    expect(await detectIndexerServer(URL, KEY)).toEqual({ serverType: null, answered: false });
    clientMock.get.mockRejectedValueOnce(httpError(401));
    axiosMock.get.mockRejectedValueOnce(httpError(404));
    expect(await detectIndexerServer(URL, KEY)).toEqual({ serverType: null, answered: true });
  });

  it('returns the detected type, asking Prowlarr with the 15 s bound', async () => {
    clientMock.get.mockResolvedValueOnce({ data: [] });
    expect(await detectIndexerServer(URL, KEY)).toEqual({ serverType: 'prowlarr', answered: true });
    expect(clientMock.get).toHaveBeenCalledWith('/indexer', { maxRedirects: 0, timeout: 15000 });
    clientMock.get.mockRejectedValueOnce(httpError(404));
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
    expect(await detectIndexerServer(URL, KEY)).toEqual({ serverType: 'newznab', answered: true });
  });

  it('gives the Prowlarr indexer list the time it is given (setup: 60 s), and keeps 15 s for caps and the key check', async () => {
    clientMock.get.mockResolvedValueOnce({ data: [] });
    expect(await detectIndexerServer(URL, KEY, { prowlarrTimeout: 60000 })).toEqual({ serverType: 'prowlarr', answered: true });
    expect(clientMock.get).toHaveBeenCalledWith('/indexer', { maxRedirects: 0, timeout: 60000 });
    clientMock.get.mockRejectedValueOnce(httpError(404));
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
    expect(await detectIndexerServer(URL, KEY, { prowlarrTimeout: 60000 })).toEqual({ serverType: 'newznab', answered: true });
    expect(axiosMock.get.mock.calls.map(([, options]) => options.timeout)).toEqual([15000, 15000]);
  });
});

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

import { detectIndexerServerType, testIndexerServer } from '@/lib/integrations/indexer-server-detect';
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
    expect(clientMock.get).toHaveBeenCalledWith('/indexer');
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

  it('shows the Newznab server description when caps answers but the key is refused', async () => {
    clientMock.get.mockRejectedValueOnce(httpError(404));
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply('<error code="100" description="Incorrect user credentials" />'));
    await expect(testIndexerServer(URL, KEY)).rejects.toThrow('Test Hydra: Incorrect user credentials');
  });
});

describe('detectIndexerServerType', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    axiosMock.get.mockReset();
  });

  it('returns null when nothing answers or the type cannot be confirmed', async () => {
    clientMock.get.mockRejectedValueOnce(noAnswerError('ECONNREFUSED'));
    expect(await detectIndexerServerType(URL, KEY)).toBeNull();
    clientMock.get.mockRejectedValueOnce(httpError(401));
    axiosMock.get.mockRejectedValueOnce(httpError(404));
    expect(await detectIndexerServerType(URL, KEY)).toBeNull();
  });

  it('returns the detected type, asking Prowlarr with the 15 s bound', async () => {
    clientMock.get.mockResolvedValueOnce({ data: [] });
    expect(await detectIndexerServerType(URL, KEY)).toBe('prowlarr');
    expect(clientMock.get).toHaveBeenCalledWith('/indexer', { timeout: 15000 });
    clientMock.get.mockRejectedValueOnce(httpError(404));
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
    expect(await detectIndexerServerType(URL, KEY)).toBe('newznab');
  });
});

/**
 * Component: Newznab Server Backend Tests
 * Documentation: documentation/phase3/newznab.md
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RMABLogger } from '@/lib/utils/logger';

const axiosMock = vi.hoisted(() => ({
  get: vi.fn(),
  isAxiosError: (error: unknown) => !!(error as { isAxiosError?: boolean } | null)?.isAxiosError,
}));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));

import { NewznabBackend, NewznabError } from '@/lib/integrations/newznab.service';
import { CAPS, ITEM, KEY, feedXml, httpError, noAnswerError, reply } from '../fixtures/newznab-feeds';


describe('NewznabBackend', () => {
  beforeEach(() => {
    axiosMock.get.mockReset();
  });

  it('reads the caps title, and returns null for a page that is not caps', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS));
    expect(await new NewznabBackend('http://hydra.test:5076', KEY).probeCaps()).toEqual({ title: 'Test Hydra' });
    axiosMock.get.mockResolvedValueOnce(reply('<!DOCTYPE html><html><body>login</body></html>'));
    expect(await new NewznabBackend('http://hydra.test:5076', KEY).probeCaps()).toBeNull();
  });

  it('marks an HTTP error status as answered and a refused connection or timeout as not answered', async () => {
    axiosMock.get.mockRejectedValueOnce(httpError(404));
    await expect(new NewznabBackend('http://hydra.test:5076', KEY).probeCaps()).rejects.toMatchObject({ answered: true, message: 'HTTP 404' });
    axiosMock.get.mockRejectedValueOnce(noAnswerError('ECONNABORTED'));
    await expect(new NewznabBackend('http://hydra.test:5076', KEY).probeCaps()).rejects.toMatchObject({ answered: false, code: 'ECONNABORTED' });
  });

  it('sends every request to the API path with redirects off and the key only as a query parameter', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    await new NewznabBackend('http://hydra.test:5076/hydra/', KEY).listIndexers();
    expect(axiosMock.get).toHaveBeenCalledTimes(2);
    for (const [url, options] of axiosMock.get.mock.calls) {
      expect(url).toBe('http://hydra.test:5076/hydra/api');
      expect(options.maxRedirects).toBe(0);
      expect(options.params.apikey).toBe(KEY);
      expect(JSON.stringify(options.headers)).not.toContain(KEY);
      expect(options.timeout).toBe(15000);
    }
    expect(axiosMock.get.mock.calls[0][1].params).toEqual({ t: 'caps', apikey: KEY });
    expect(axiosMock.get.mock.calls[1][1].params).toEqual({ t: 'search', cat: 3030, limit: 1, apikey: KEY });
  });

  it('treats a redirect as a failure and makes no second request', async () => {
    axiosMock.get.mockRejectedValueOnce(httpError(302, { response: { status: 302, headers: { location: 'http://other.test/api' } } }));
    await expect(new NewznabBackend('http://hydra.test:5076', KEY).probeCaps()).rejects.toThrow('the server redirected; enter the final address');
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockRejectedValueOnce(httpError(301));
    await expect(new NewznabBackend('http://hydra.test:5076', KEY).search('book', [3030])).rejects.toThrow(/redirected/);
    expect(axiosMock.get).toHaveBeenCalledTimes(3);
  });

  it('throws the server description when the key is refused, with the key removed', async () => {
    axiosMock.get
      .mockResolvedValueOnce(reply(CAPS))
      .mockResolvedValueOnce(reply(`<error code="100" description="Incorrect user credentials (${KEY})" />`));
    const error = await new NewznabBackend('http://hydra.test:5076', KEY).listIndexers().catch((e) => e);
    expect(error).toBeInstanceOf(NewznabError);
    expect(error.message).toMatch(/^Test Hydra: Incorrect user credentials/);
    expect(error.message).not.toContain(KEY);
  });

  it('says so when the search reply is not a result feed', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply('<html><body>hi</body></html>'));
    await expect(new NewznabBackend('http://hydra.test:5076', KEY).checkKey()).rejects.toThrow('Test Hydra did not return a search result feed');
  });

  it('lists one Usenet indexer named after caps, else after the host', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml('')));
    expect(await new NewznabBackend('http://hydra.test:5076', KEY).listIndexers()).toEqual([
      { id: 1, name: 'Test Hydra', enable: true, protocol: 'usenet', priority: 25, capabilities: { supportsRss: true } },
    ]);
    axiosMock.get.mockResolvedValueOnce(reply('<caps><limits max="1"/></caps>')).mockResolvedValueOnce(reply(feedXml('')));
    expect((await new NewznabBackend('http://hydra.test:5076', KEY).listIndexers())[0].name).toBe('hydra.test');
  });

  it('names results after the host while caps fails, and after the caps title once it answers', async () => {
    const backend = new NewznabBackend('http://hydra.test:5076', KEY);
    axiosMock.get.mockRejectedValueOnce(httpError(503)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    expect((await backend.search('book', [3030]))[0].indexer).toBe('hydra.test');
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    expect((await backend.search('book', [3030]))[0].indexer).toBe('Test Hydra');
  });

  it('searches with q, categories and the API path, at a base that already ends in /api', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    const results = await new NewznabBackend('https://nzb.test/api', KEY).search('the book', [3030, 3040]);
    const [url, options] = axiosMock.get.mock.calls[1];
    expect(url).toBe('https://nzb.test/api');
    expect(options.params).toEqual({ t: 'search', cat: '3030,3040', limit: 100, extended: 1, q: 'the book', apikey: KEY });
    expect(results[0].downloadUrl).toBe('https://nzb.test/api?t=get&id=123456789012345678901');
  });

  it('sends no q for RSS', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    await new NewznabBackend('http://hydra.test:5076', KEY).search(undefined, [3030]);
    expect(axiosMock.get.mock.calls[1][1].params).toEqual({ t: 'search', cat: '3030', limit: 100, extended: 1, apikey: KEY });
  });

  it('puts configured credentials on requests only, never in a result', async () => {
    axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
    const results = await new NewznabBackend('http://u:p@hydra.test:5076', KEY).search('book', [3030]);
    expect(axiosMock.get.mock.calls[1][0]).toBe('http://u:p@hydra.test:5076/api');
    expect(results).toHaveLength(1);
    const serialized = JSON.stringify(results);
    expect(serialized).not.toContain('u:p@');
    expect(serialized).not.toContain(KEY);
    expect(results[0].downloadUrl).toBe('http://hydra.test:5076/api?t=get&id=123456789012345678901');
  });

  describe('logging', () => {
    const logged: unknown[][] = [];
    beforeEach(() => {
      logged.length = 0;
      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        vi.spyOn(RMABLogger.prototype, level).mockImplementation(function (...args: unknown[]) {
          logged.push(args);
        });
      }
    });
    afterEach(() => vi.restoreAllMocks());

    it('never logs the key or the configured credentials (success, error reply, HTTP 500, no answer)', async () => {
      const backend = () => new NewznabBackend('http://u:secret-pass@hydra.test:5076', KEY);
      axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(feedXml(ITEM)));
      await backend().search('book', [3030]);
      axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockResolvedValueOnce(reply(`<error code="100" description="bad ${KEY}" />`));
      await backend().search('book', [3030]).catch(() => undefined);
      axiosMock.get.mockResolvedValueOnce(reply(CAPS)).mockRejectedValueOnce(httpError(500));
      await backend().search('book', [3030]).catch(() => undefined);
      axiosMock.get.mockRejectedValueOnce(noAnswerError('ECONNREFUSED'));
      expect(await backend().ping()).toBe(false);

      expect(logged.length).toBeGreaterThan(0);
      const text = JSON.stringify(logged);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain('secret-pass');
    });
  });
});

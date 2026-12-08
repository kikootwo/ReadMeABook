/**
 * Component: Newznab Backend Tests
 * Documentation: documentation/phase3/newznab.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newznabNzbName } from '@/lib/integrations/newznab';
import { ProwlarrService } from '@/lib/integrations/prowlarr.service';
import { isProwlarrDownloadUrl, parseProwlarrBase, toConfiguredProwlarrUrl } from '@/lib/utils/prowlarr-url';

const clientMock = vi.hoisted(() => ({ get: vi.fn(), interceptors: { request: { use: vi.fn() } } }));
const axiosMock = vi.hoisted(() => ({ create: vi.fn(() => clientMock), get: vi.fn() }));
const managerMock = vi.hoisted(() => ({ hasClientForProtocol: vi.fn() }));

vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => ({}) }));
vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => managerMock,
}));

const BASE = 'https://indexer.example';
const CAPS = '<caps><server title="Example Indexer"/></caps>';
const item = (body: string) => `<rss><channel><item>${body}</item></channel></rss>`;
const ITEM = item(`
  <title>Author - Book &#39;One&#39; M4B</title>
  <enclosure url="http://elsewhere:1/getnzb/api/-6695670071616419406?apikey=x" length="5"/>
  <guid isPermaLink="false">-6695670071616419406</guid>
  <size>457173591</size>`);
const notFound = Object.assign(new Error('404'), { response: { status: 404 } });

function answer(feed: string, caps = CAPS) {
  axiosMock.get.mockImplementation(async (_url: string, config: { params: { t: string } }) => ({
    data: config.params.t === 'caps' ? caps : feed,
  }));
}

describe('Newznab backend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientMock.get.mockReset();
    clientMock.get.mockRejectedValue(notFound);
    managerMock.hasClientForProtocol.mockImplementation(async (p: string) => p === 'usenet');
    answer(ITEM);
  });

  it('lists the server as one usenet indexer named by its caps', async () => {
    const indexers = await new ProwlarrService(BASE, 'secret').getIndexers();
    expect(indexers).toEqual([expect.objectContaining({ id: 1, name: 'Example Indexer', protocol: 'usenet' })]);
  });

  it('does not report a connection when the key is refused', async () => {
    answer('<error code="100" description="Invalid API Key"/>');
    await expect(new ProwlarrService(BASE, 'wrong').getIndexers()).rejects.toThrow('Invalid API Key');
  });

  it('is also detected when the server answers 200 with something else', async () => {
    clientMock.get.mockResolvedValue({ data: '<error code="202"/>' });
    expect(await new ProwlarrService(BASE, 'secret').getIndexers()).toHaveLength(1);
  });

  it.each([BASE, `${BASE}/api`])('searches and builds keyless t=get links for %s', async (url) => {
    const results = await new ProwlarrService(url, 'secret').search('book', { categories: [3030, 3040] });

    expect(results).toEqual([
      expect.objectContaining({
        title: "Author - Book 'One' M4B",
        size: 457173591,
        format: 'M4B',
        protocol: 'usenet',
        downloadUrl: `${BASE}/api?t=get&id=-6695670071616419406`,
      }),
    ]);
    expect(axiosMock.get).toHaveBeenLastCalledWith(
      `${BASE}/api`,
      expect.objectContaining({ params: expect.objectContaining({ q: 'book', cat: '3030,3040' }) })
    );
  });

  it.each([
    ['the link id', '<link>https://x/api?t=get&amp;id=abc123&amp;apikey=k</link><guid>https://x/details/zzz</guid>'],
    ['the guid attribute', '<link>https://x/getnzb/n.nzb</link><newznab:attr name="guid" value="abc123"/>'],
    ['the guid URL', '<link>https://x/getnzb/n.nzb</link><guid>https://x/details/abc123</guid>'],
  ])('takes the release id from %s', async (_source, body) => {
    answer(item(`<title>Book</title>${body}`));
    const [result] = await new ProwlarrService(BASE, 'secret').search('book');
    expect(result.downloadUrl).toBe(`${BASE}/api?t=get&id=abc123`);
  });

  it('serves the RSS check from a search without a query', async () => {
    const service = new ProwlarrService(BASE, 'secret');

    expect(await service.getRssFeed(1)).toHaveLength(1);
    expect(axiosMock.get.mock.calls.at(-1)?.[1].params.q).toBeUndefined();
  });

  it('fails on a Newznab error reply', async () => {
    answer('<error code="100" description="Wrong api key"/>');
    await expect(new ProwlarrService(BASE, 'secret').search('book')).rejects.toThrow('Wrong api key');
  });

  it('stays with Prowlarr when the server did not answer, or is not Newznab', async () => {
    clientMock.get.mockRejectedValue(new Error('down'));
    await expect(new ProwlarrService(BASE, 'secret').getIndexers()).rejects.toThrow('check the server URL and API key');
    expect(axiosMock.get).not.toHaveBeenCalled();

    clientMock.get.mockRejectedValue(notFound);
    answer('', '<html></html>');
    await expect(new ProwlarrService(BASE, 'secret').getIndexers()).rejects.toThrow('check the server URL and API key');
  });

  it('names the NZB after the release for t=get links only', () => {
    expect(newznabNzbName(`${BASE}/api?t=get&id=1`, 'Author - Book: One/Two')).toBe('Author - Book  One Two.nzb');
    expect(newznabNzbName(`${BASE}/api?t=get&id=1`)).toBeNull();
    expect(newznabNzbName(`${BASE}/1/download?link=x`, 'Book')).toBeNull();
  });

  it('trusts only t=get links on the configured server', () => {
    const base = parseProwlarrBase(BASE);
    const link = `${BASE}/api?t=get&id=-123`;
    const apiBase = parseProwlarrBase(`${BASE}/api`);

    expect(isProwlarrDownloadUrl(link, base)).toBe(true);
    expect(toConfiguredProwlarrUrl(link, base)).toBe(link);
    expect(toConfiguredProwlarrUrl(`${BASE}/api?t=get&id=1`, apiBase)).toBe(`${BASE}/api?t=get&id=1`);
    for (const bad of [
      'https://evil.example/api?t=get&id=1',
      `${BASE}/api?t=search&id=1`,
      `${BASE}/api?t=get`,
      `${BASE}/api?t=get&id=1&t=user`,
      `${BASE}/api?t=get&id=1&extra=1`,
      `${BASE}/other?t=get&id=1`,
    ]) {
      expect(isProwlarrDownloadUrl(bad, base)).toBe(false);
      expect(toConfiguredProwlarrUrl(bad, base)).toBeNull();
    }
  });
});

/**
 * Component: NZB upload name for Newznab t=get links (SABnzbd and NZBGet)
 * Documentation: documentation/phase3/download-clients.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const clientMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const axiosMock = vi.hoisted(() => ({ create: vi.fn(() => clientMock), get: vi.fn(), isAxiosError: vi.fn(() => false) }));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: vi.fn(async () => ({ get: vi.fn() })) }));
vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => ({ getClientForProtocol: vi.fn(), getAllClients: vi.fn(), hasClientForProtocol: vi.fn() }),
  invalidateDownloadClientManager: vi.fn(),
}));

import { SABnzbdService } from '@/lib/integrations/sabnzbd.service';
import { NZBGetService } from '@/lib/integrations/nzbget.service';

const LINK = 'http://hydra.test:5076/api?t=get&id=abc';
const TITLE = 'Author - Book: One';
const NEWZNAB_AUTH = { prowlarrBaseUrl: 'http://hydra.test:5076', apiKey: 'key-123', serverType: 'newznab' as const };
const NZBGET_CONFIG = {
  data: { result: [{ Name: 'DestDir', Value: '/downloads' }, { Name: 'Category1.Name', Value: 'readmeabook' }, { Name: 'Category1.DestDir', Value: '/downloads' }] },
};
const appendedName = () =>
  clientMock.post.mock.calls.find((call) => (call[1] as { method?: string } | undefined)?.method === 'append')![1].params[0];

describe('NZB upload name for a t=get link without Content-Disposition (Newznab install)', () => {
  beforeEach(() => {
    clientMock.get.mockReset();
    clientMock.post.mockReset();
    axiosMock.get.mockReset();
    axiosMock.get.mockResolvedValue({ data: Buffer.from('nzb-content'), headers: {} });
  });

  it('SABnzbd uploads the release title', async () => {
    clientMock.get.mockResolvedValueOnce({
      data: { config: { version: '1', misc: { complete_dir: '/downloads' }, categories: { '*': { dir: '' }, books: { dir: '' } } } },
    });
    clientMock.post.mockResolvedValueOnce({ data: { status: true, nzo_ids: ['nzb-2'] } });

    await new SABnzbdService('http://sab', 'key', 'books', '/downloads').addNZB(LINK, { category: 'books', releaseTitle: TITLE, sourceAuth: NEWZNAB_AUTH });

    expect(clientMock.post.mock.calls[0][1].getBuffer().toString()).toContain('filename="Author - Book One.nzb"');
  });

  it('NZBGet uploads the release title', async () => {
    clientMock.post
      .mockResolvedValueOnce({
        data: {
          result: [
            { Name: 'DestDir', Value: '/downloads' },
            { Name: 'Category1.Name', Value: 'readmeabook' },
            { Name: 'Category1.DestDir', Value: '/downloads' },
          ],
        },
      })
      .mockResolvedValueOnce({ data: { result: 52 } });

    await new NZBGetService('http://nzbget:6789', 'nzbget', 'pass', 'readmeabook', '/downloads').addDownload(LINK, { releaseTitle: TITLE, sourceAuth: NEWZNAB_AUTH });

    const appendCall = clientMock.post.mock.calls.find((call) => (call[1] as { method?: string } | undefined)?.method === 'append');
    expect(appendCall![1].params[0]).toBe('Author - Book One.nzb');
  });

  it('keeps the old name without a release title', async () => {
    clientMock.post
      .mockResolvedValueOnce({ data: { result: [{ Name: 'DestDir', Value: '/downloads' }, { Name: 'Category1.Name', Value: 'readmeabook' }, { Name: 'Category1.DestDir', Value: '/downloads' }] } })
      .mockResolvedValueOnce({ data: { result: 53 } });

    await new NZBGetService('http://nzbget:6789', 'nzbget', 'pass', 'readmeabook', '/downloads').addDownload(LINK);

    const appendCall = clientMock.post.mock.calls.find((call) => (call[1] as { method?: string } | undefined)?.method === 'append');
    expect(appendCall![1].params[0]).toBe('api.nzb');
  });

  it('keeps the old name for the same link on a Prowlarr install', async () => {
    clientMock.post.mockResolvedValueOnce(NZBGET_CONFIG).mockResolvedValueOnce({ data: { result: 54 } });

    await new NZBGetService('http://nzbget:6789', 'nzbget', 'pass', 'readmeabook', '/downloads').addDownload(LINK, {
      releaseTitle: TITLE,
      sourceAuth: { ...NEWZNAB_AUTH, serverType: 'prowlarr' },
    });

    expect(appendedName()).toBe('api.nzb');
  });
});

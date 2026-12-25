import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateSeriesDownload: vi.fn(),
  updateRequestMany: vi.fn(),
  createManyDownloadHistory: vi.fn(),
  updateManyDownloadHistory: vi.fn(),
  addDownload: vi.fn(),
  getDownload: vi.fn(),
  getClientForProtocol: vi.fn(),
  addMonitorSeriesPackJob: vi.fn(),
  addSplitSeriesPackJob: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    seriesDownload: {
      findUnique: mocks.findUnique,
      update: mocks.updateSeriesDownload,
    },
    request: {
      updateMany: mocks.updateRequestMany,
    },
    downloadHistory: {
      createMany: mocks.createManyDownloadHistory,
      updateMany: mocks.updateManyDownloadHistory,
    },
  },
}));

vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({}),
}));

vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => ({
    getClientServiceForProtocol: async () => ({
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: mocks.addDownload,
      getDownload: mocks.getDownload,
    }),
    getClientForProtocol: mocks.getClientForProtocol,
  }),
}));

vi.mock('@/lib/integrations/prowlarr-connection', () => ({
  getProwlarrConnection: async () => ({
    base: { origin: 'http://prowlarr:9696', basePath: '' },
    baseUrl: 'http://prowlarr:9696',
    apiKey: 'secret',
    serverType: 'prowlarr',
  }),
}));

vi.mock('@/lib/services/job-queue.service', () => ({
  getJobQueueService: () => ({
    addMonitorSeriesPackJob: mocks.addMonitorSeriesPackJob,
    addSplitSeriesPackJob: mocks.addSplitSeriesPackJob,
  }),
}));

vi.mock('@/lib/utils/logger', () => {
  const noopLogger = () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  });
  return {
    RMABLogger: {
      forJob: noopLogger,
      create: noopLogger,
    },
  };
});

import { processDownloadSeriesPack } from '@/lib/processors/download-series-pack.processor';
import { processMonitorSeriesPack } from '@/lib/processors/monitor-series-pack.processor';

describe('download & monitor series pack processors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getClientForProtocol.mockResolvedValue({
      category: 'readmeabook',
      remotePathMappingEnabled: false,
    });
  });

  it('adds 1 torrent, creates shared DownloadHistory for all child requests, and queues monitor', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'sd-1',
      status: 'pending',
      requests: [
        { id: 'req-1', audiobookId: 'ab-1', status: 'pending' },
        { id: 'req-2', audiobookId: 'ab-2', status: 'pending' },
      ],
    });

    mocks.addDownload.mockResolvedValue({
      id: 'abc123hash',
      alreadyInClient: false,
      infoHash: 'abc123hash',
    });

    const res = await processDownloadSeriesPack({
      seriesDownloadId: 'sd-1',
      torrent: {
        indexer: 'MAM',
        indexerId: 1,
        title: 'Series Books 1-2 [M4B]',
        size: 1_000_000_000,
        seeders: 20,
        publishDate: new Date(),
        downloadUrl: 'http://prowlarr:9696/1/download?link=xyz',
        guid: 'g1',
        protocol: 'torrent',
      },
    });

    expect(res.success).toBe(true);
    expect(mocks.addDownload).toHaveBeenCalledTimes(1);
    expect(mocks.createManyDownloadHistory).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ requestId: 'req-1', torrentHash: 'abc123hash', selected: true }),
        expect.objectContaining({ requestId: 'req-2', torrentHash: 'abc123hash', selected: true }),
      ]),
    });
    expect(mocks.addMonitorSeriesPackJob).toHaveBeenCalledWith('sd-1', 'abc123hash', 'qbittorrent', 10);
  });

  it('syncs progress and transitions to split_series_pack when completed', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'sd-1',
      status: 'downloading',
      requests: [
        { id: 'req-1', status: 'downloading' },
        { id: 'req-2', status: 'downloading' },
      ],
    });

    mocks.getDownload.mockResolvedValue({
      status: 'completed',
      progress: 1,
      downloadSpeed: 0,
      downloadPath: '/downloads/series-pack',
      savePath: '/downloads',
    });

    const res = await processMonitorSeriesPack({
      seriesDownloadId: 'sd-1',
      downloadClientId: 'abc123hash',
      downloadClient: 'qbittorrent',
    });

    expect(res.success).toBe(true);
    expect(res.completed).toBe(true);
    expect(mocks.updateManyDownloadHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          downloadStatus: 'completed',
          downloadPath: '/downloads/series-pack',
        }),
      })
    );
    expect(mocks.addSplitSeriesPackJob).toHaveBeenCalledWith('sd-1', '/downloads/series-pack');
  });

  it('marks pack and active children failed without triggering N searches on client failure', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'sd-1',
      status: 'downloading',
      requests: [{ id: 'req-1', status: 'downloading' }],
    });

    mocks.getDownload.mockResolvedValue({
      status: 'failed',
      progress: 0.3,
      downloadSpeed: 0,
      errorMessage: 'Tracker error',
    });

    const res = await processMonitorSeriesPack({
      seriesDownloadId: 'sd-1',
      downloadClientId: 'abc123hash',
      downloadClient: 'qbittorrent',
    });

    expect(res.success).toBe(false);
    expect(res.completed).toBe(true);
    expect(mocks.updateSeriesDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sd-1' },
        data: expect.objectContaining({ status: 'failed' }),
      })
    );
    expect(mocks.addSplitSeriesPackJob).not.toHaveBeenCalled();
  });
});

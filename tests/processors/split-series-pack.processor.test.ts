import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateSeriesDownload: vi.fn(),
  updateRequestMany: vi.fn(),
  updateDownloadHistory: vi.fn(),
  addOrganizeJob: vi.fn(),
  addSearchJob: vi.fn(),
  scanSeriesPack: vi.fn(),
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
      update: mocks.updateDownloadHistory,
    },
  },
}));

vi.mock('@/lib/services/job-queue.service', () => ({
  getJobQueueService: () => ({
    addOrganizeJob: mocks.addOrganizeJob,
    addSearchJob: mocks.addSearchJob,
  }),
}));

vi.mock('@/lib/utils/series-pack-scanner', () => ({
  scanSeriesPack: mocks.scanSeriesPack,
}));

vi.mock('@/lib/utils/logger', () => ({
  RMABLogger: {
    forJob: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

import { processSplitSeriesPack } from '@/lib/processors/split-series-pack.processor';

describe('processSplitSeriesPack', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fans out organize_files with exact selectedFiles and cleanupSource=false, persisting selectedFiles on DownloadHistory', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'sd-1',
      seriesTitle: 'Harry Potter',
      author: 'J.K. Rowling',
      status: 'splitting',
      fallbackToSingle: true,
      allSeriesBooks: [
        { asin: 'B017V4IM1G', title: "Harry Potter and the Sorcerer's Stone", seriesPart: '1' },
        { asin: 'B017V4IWVG', title: 'Harry Potter and the Chamber of Secrets', seriesPart: '2' },
        { asin: 'B017V4JA2Q', title: 'Harry Potter and the Prisoner of Azkaban', seriesPart: '3' },
      ],
      requests: [
        {
          id: 'req-2',
          audiobookId: 'ab-2',
          status: 'downloading',
          audiobook: {
            id: 'ab-2',
            audibleAsin: 'B017V4IWVG',
            title: 'Harry Potter and the Chamber of Secrets',
            author: 'J.K. Rowling',
            seriesPart: '2',
          },
          downloadHistory: [{ id: 'dh-2' }],
        },
        {
          id: 'req-3',
          audiobookId: 'ab-3',
          status: 'downloading',
          audiobook: {
            id: 'ab-3',
            audibleAsin: 'B017V4JA2Q',
            title: 'Harry Potter and the Prisoner of Azkaban',
            author: 'J.K. Rowling',
            seriesPart: '3',
          },
          downloadHistory: [{ id: 'dh-3' }],
        },
      ],
    });

    mocks.scanSeriesPack.mockResolvedValue({
      groups: [
        {
          folderPath: '/downloads/hp-pack/01 - Sorcerers Stone',
          folderName: '01 - Sorcerers Stone',
          relativePath: '01 - Sorcerers Stone',
          audioFileCount: 1,
          totalSizeBytes: 500,
          metadata: {},
          searchTerm: 'Sorcerers Stone',
          metadataSource: 'folder_name',
          audioFiles: ['book1.m4b'],
          groupingKey: 'k1',
        },
        {
          folderPath: '/downloads/hp-pack/02 - Chamber of Secrets',
          folderName: '02 - Chamber of Secrets',
          relativePath: '02 - Chamber of Secrets',
          audioFileCount: 2,
          totalSizeBytes: 500,
          metadata: {},
          searchTerm: 'Chamber of Secrets',
          metadataSource: 'folder_name',
          audioFiles: ['part1.m4b', 'part2.m4b'],
          groupingKey: 'k2',
        },
      ],
      nestedArchivesFound: false,
      archiveFiles: [],
      singleOmnibusFile: false,
    });

    const result = await processSplitSeriesPack({
      seriesDownloadId: 'sd-1',
      downloadPath: '/downloads/hp-pack',
      jobId: 'job-1',
    });

    expect(result.status).toBe('partial');
    expect(result.matchedCount).toBe(1);
    expect(result.missingCount).toBe(1);

    // Book 2 matched → persisted selectedFiles on dh-2 and queued organize_files with cleanupSource=false
    expect(mocks.updateDownloadHistory).toHaveBeenCalledWith({
      where: { id: 'dh-2' },
      data: {
        selectedFiles: [
          '02 - Chamber of Secrets/part1.m4b',
          '02 - Chamber of Secrets/part2.m4b',
        ],
      },
    });

    expect(mocks.addOrganizeJob).toHaveBeenCalledTimes(1);
    expect(mocks.addOrganizeJob).toHaveBeenCalledWith(
      'req-2',
      'ab-2',
      '/downloads/hp-pack',
      undefined,
      false,
      ['02 - Chamber of Secrets/part1.m4b', '02 - Chamber of Secrets/part2.m4b'],
      'dh-2'
    );

    // Book 3 missing from pack with fallbackToSingle=true → queued search_indexers
    expect(mocks.addSearchJob).toHaveBeenCalledTimes(1);
    expect(mocks.addSearchJob).toHaveBeenCalledWith('req-3', {
      id: 'ab-3',
      title: 'Harry Potter and the Prisoner of Azkaban',
      author: 'J.K. Rowling',
      asin: 'B017V4JA2Q',
    });

    // SeriesDownload splitSummary saved with Book 1 skipped as already owned
    expect(mocks.updateSeriesDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sd-1' },
        data: expect.objectContaining({
          status: 'partial',
          splitSummary: expect.objectContaining({
            skippedNotRequested: [
              expect.objectContaining({ asin: 'B017V4IM1G' }),
            ],
          }),
        }),
      })
    );
  });

  it('marks requests awaiting_import when nested archives are detected', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'sd-2',
      seriesTitle: 'Dune',
      author: 'Frank Herbert',
      status: 'splitting',
      fallbackToSingle: false,
      allSeriesBooks: [],
      requests: [
        {
          id: 'req-1',
          audiobookId: 'ab-1',
          status: 'downloading',
          audiobook: { id: 'ab-1', audibleAsin: 'B001', title: 'Dune', author: 'Frank Herbert', seriesPart: '1' },
          downloadHistory: [{ id: 'dh-1' }],
        },
      ],
    });

    mocks.scanSeriesPack.mockResolvedValue({
      groups: [],
      nestedArchivesFound: true,
      archiveFiles: ['Dune1.zip', 'Dune2.zip'],
      singleOmnibusFile: false,
    });

    const result = await processSplitSeriesPack({
      seriesDownloadId: 'sd-2',
      downloadPath: '/downloads/dune-pack',
    });

    expect(result.status).toBe('failed');
    expect(mocks.addOrganizeJob).not.toHaveBeenCalled();
    expect(mocks.updateRequestMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'awaiting_import' }),
      })
    );
  });
});

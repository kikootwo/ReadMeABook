import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  seriesUpdateMany: vi.fn(),
  requestFindMany: vi.fn(),
  requestUpdateMany: vi.fn(),
  requestCount: vi.fn(),
  historyUpdateMany: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    seriesDownload: {
      updateMany: mocks.seriesUpdateMany,
    },
    request: {
      findMany: mocks.requestFindMany,
      updateMany: mocks.requestUpdateMany,
      count: mocks.requestCount,
    },
    downloadHistory: {
      updateMany: mocks.historyUpdateMany,
    },
  },
}));

import {
  markSeriesDownloadFailed,
  cancelSeriesDownloadIfNoActiveChildren,
} from '@/lib/services/series-download-lifecycle';

describe('series-download-lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('markSeriesDownloadFailed', () => {
    it('marks an active pack, active children, and downloading history failed', async () => {
      mocks.seriesUpdateMany.mockResolvedValue({ count: 1 });
      mocks.requestFindMany.mockResolvedValue([{ id: 'req-1' }, { id: 'req-2' }]);
      mocks.requestUpdateMany.mockResolvedValue({ count: 2 });
      mocks.historyUpdateMany.mockResolvedValue({ count: 2 });

      const changed = await markSeriesDownloadFailed('sd-1', 'Client unreachable');

      expect(changed).toBe(true);
      expect(mocks.seriesUpdateMany).toHaveBeenCalledWith({
        where: { id: 'sd-1', status: { in: ['pending', 'downloading', 'splitting'] } },
        data: { status: 'failed', errorMessage: 'Client unreachable' },
      });
      expect(mocks.requestUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: { in: ['req-1', 'req-2'] },
            deletedAt: null,
            status: { in: ['pending', 'searching', 'downloading'] },
          },
          data: expect.objectContaining({
            status: 'failed',
            errorMessage: 'Series pack failed: Client unreachable',
          }),
        })
      );
      expect(mocks.historyUpdateMany).toHaveBeenCalledWith({
        where: {
          requestId: { in: ['req-1', 'req-2'] },
          selected: true,
          downloadStatus: 'downloading',
        },
        data: {
          downloadStatus: 'failed',
          downloadError: 'Client unreachable',
        },
      });
    });

    it('leaves already-cancelled or completed packs untouched', async () => {
      mocks.seriesUpdateMany.mockResolvedValue({ count: 0 });

      const changed = await markSeriesDownloadFailed('sd-done', 'Late error');

      expect(changed).toBe(false);
      expect(mocks.requestFindMany).not.toHaveBeenCalled();
      expect(mocks.requestUpdateMany).not.toHaveBeenCalled();
    });
  });

  describe('cancelSeriesDownloadIfNoActiveChildren', () => {
    it('cancels an active pack when no active child requests remain', async () => {
      mocks.requestCount.mockResolvedValue(0);
      mocks.seriesUpdateMany.mockResolvedValue({ count: 1 });

      const cancelled = await cancelSeriesDownloadIfNoActiveChildren('sd-1');

      expect(cancelled).toBe(true);
      expect(mocks.seriesUpdateMany).toHaveBeenCalledWith({
        where: {
          id: 'sd-1',
          status: { in: ['pending', 'awaiting_approval', 'downloading', 'splitting'] },
        },
        data: { status: 'cancelled' },
      });
    });

    it('does nothing when at least one active child request remains', async () => {
      mocks.requestCount.mockResolvedValue(2);

      const cancelled = await cancelSeriesDownloadIfNoActiveChildren('sd-1');

      expect(cancelled).toBe(false);
      expect(mocks.seriesUpdateMany).not.toHaveBeenCalled();
    });
  });
});

/**
 * Component: Monitor Series Pack Job Processor
 * Documentation: documentation/features/series-pack-download.md
 *
 * Polls a single series-pack download in qBittorrent / Transmission / Deluge /
 * SABnzbd / NZBGet, syncs progress to SeriesDownload and all active child Requests,
 * handles qBittorrent TempPathEnabled relocation grace, and queues split_series_pack
 * once the download completes.
 */

import { MonitorSeriesPackPayload, getJobQueueService } from '../services/job-queue.service';
import { prisma } from '../db';
import { RMABLogger } from '../utils/logger';
import { PathMapper, PathMappingConfig } from '../utils/path-mapper';
import { getConfigService } from '../services/config.service';
import { getDownloadClientManager } from '../services/download-client-manager.service';
import { CLIENT_PROTOCOL_MAP, DownloadClientType } from '../interfaces/download-client.interface';
import { isTransientConnectionError } from '../utils/connection-errors';

const BASE_POLL_INTERVAL = 10;
const MAX_POLL_INTERVAL = 300;
const MAX_CONNECTION_FAILURES = 30;
const MAX_PATH_WAIT = 6;
const NOT_REMOVED = { OR: [{ downloadStatus: null }, { downloadStatus: { not: 'removed' } }] };

function getBackoffDelay(stallCount: number): number {
  if (stallCount <= 0) return BASE_POLL_INTERVAL;
  return Math.min(BASE_POLL_INTERVAL * Math.pow(2, stallCount), MAX_POLL_INTERVAL);
}

async function requeueMonitor(
  payload: MonitorSeriesPackPayload,
  delaySeconds: number,
  lastProgress?: number,
  stallCount?: number,
  pathWaitCount?: number,
  connectionFailureCount?: number
): Promise<void> {
  const jobQueue = getJobQueueService();
  await jobQueue.addMonitorSeriesPackJob(
    payload.seriesDownloadId,
    payload.downloadClientId,
    payload.downloadClient,
    delaySeconds,
    lastProgress,
    stallCount,
    pathWaitCount,
    connectionFailureCount
  );
}

export async function processMonitorSeriesPack(payload: MonitorSeriesPackPayload): Promise<{
  success: boolean;
  completed: boolean;
  seriesDownloadId: string;
  progress?: number;
  downloadPath?: string;
  message: string;
}> {
  const {
    seriesDownloadId,
    downloadClientId,
    downloadClient,
    jobId,
    lastProgress: prevProgress,
    stallCount: prevStallCount,
    pathWaitCount: prevPathWaitCount,
    connectionFailureCount: prevConnectionFailures,
  } = payload;

  const logger = RMABLogger.forJob(jobId, 'MonitorSeriesPack');

  const seriesDownload = await prisma.seriesDownload.findUnique({
    where: { id: seriesDownloadId },
    include: {
      requests: {
        where: { deletedAt: null, status: { in: ['downloading', 'pending', 'searching'] } },
        select: { id: true, status: true },
      },
    },
  });

  if (!seriesDownload) {
    logger.warn(`SeriesDownload ${seriesDownloadId} not found, stopping monitor`);
    return { success: true, completed: true, seriesDownloadId, message: 'SeriesDownload not found' };
  }

  if (seriesDownload.status === 'cancelled' || seriesDownload.requests.length === 0) {
    logger.info(`SeriesDownload ${seriesDownloadId} cancelled or no active child requests left, stopping monitor`);
    if (seriesDownload.status !== 'cancelled') {
      await prisma.seriesDownload.update({
        where: { id: seriesDownloadId },
        data: { status: 'cancelled' },
      });
    }
    return { success: true, completed: true, seriesDownloadId, message: 'Series pack cancelled, monitoring stopped' };
  }

  const activeChildIds = seriesDownload.requests.map((r) => r.id);

  try {
    const configService = getConfigService();
    const manager = getDownloadClientManager(configService);
    const protocol = CLIENT_PROTOCOL_MAP[downloadClient as DownloadClientType];
    if (!protocol) {
      throw new Error(`Unknown download client type: ${downloadClient}`);
    }
    const client = await manager.getClientServiceForProtocol(protocol);
    if (!client) {
      throw new Error(`No ${downloadClient} client configured`);
    }

    const info = await client.getDownload(downloadClientId);
    if (!info) {
      throw new Error(`Download ${downloadClientId} not found in ${downloadClient}`);
    }

    const progressPercent = Math.round(info.progress * 100);
    const progressState = info.status;

    await prisma.seriesDownload.update({
      where: { id: seriesDownloadId },
      data: { progress: progressPercent },
    });

    await prisma.request.updateMany({
      where: { id: { in: activeChildIds }, status: 'downloading', deletedAt: null },
      data: { progress: progressPercent, updatedAt: new Date() },
    });

    await prisma.downloadHistory.updateMany({
      where: {
        requestId: { in: activeChildIds },
        downloadClientId,
        selected: true,
        ...NOT_REMOVED,
      },
      data: { downloadStatus: progressState },
    });

    if (progressState === 'completed' || progressState === 'seeding') {
      const downloadPath = info.downloadPath;
      if (!downloadPath) {
        throw new Error('Download path not available from download client');
      }

      // qBittorrent TempPathEnabled relocation grace (same as monitor-download.processor.ts)
      if (info.savePath && downloadPath) {
        const normalizedSave = PathMapper.normalizePath(info.savePath);
        const normalizedDownload = PathMapper.normalizePath(downloadPath);
        const isRelocated = normalizedDownload === normalizedSave
          || normalizedDownload.startsWith(normalizedSave + '/');
        if (!isRelocated) {
          const waitCount = (prevPathWaitCount ?? 0) + 1;
          if (waitCount < MAX_PATH_WAIT) {
            const delay = Math.min(10, waitCount * 2);
            logger.info(`Pack download still in temp location, waiting (${waitCount}/${MAX_PATH_WAIT})`);
            await requeueMonitor(payload, delay, 100, 0, waitCount);
            return { success: true, completed: false, seriesDownloadId, message: 'Waiting for file relocation' };
          }
          logger.warn(`qBittorrent did not relocate ${downloadPath} to ${info.savePath}; proceeding from current path`);
        }
      }

      const clientConfig = await manager.getClientForProtocol(protocol);
      const pathMappingConfig: PathMappingConfig = clientConfig && clientConfig.remotePathMappingEnabled
        ? {
            enabled: true,
            remotePath: clientConfig.remotePath || '',
            localPath: clientConfig.localPath || '',
          }
        : { enabled: false, remotePath: '', localPath: '' };

      const mappedPath = PathMapper.transform(downloadPath, pathMappingConfig);

      logger.info(`Series pack download completed at ${mappedPath}; queueing split_series_pack`);

      await prisma.downloadHistory.updateMany({
        where: {
          requestId: { in: activeChildIds },
          downloadClientId,
          selected: true,
          ...NOT_REMOVED,
        },
        data: {
          downloadStatus: 'completed',
          completedAt: new Date(),
          downloadPath: mappedPath,
        },
      });

      await prisma.seriesDownload.update({
        where: { id: seriesDownloadId },
        data: {
          status: 'splitting',
          progress: 100,
          downloadPath: mappedPath,
        },
      });

      const jobQueue = getJobQueueService();
      await jobQueue.addSplitSeriesPackJob(seriesDownloadId, mappedPath);

      return {
        success: true,
        completed: true,
        seriesDownloadId,
        progress: 100,
        downloadPath: mappedPath,
        message: 'Series pack downloaded; splitting books',
      };
    }

    if (progressState === 'failed') {
      const errorMessage = info.errorMessage || `Download failed in ${downloadClient}`;
      logger.error(`Series pack download failed: ${errorMessage}`);

      // Per plan: mark pack and active children failed cleanly — do NOT auto-fire N individual searches.
      await prisma.seriesDownload.update({
        where: { id: seriesDownloadId },
        data: { status: 'failed', errorMessage },
      });

      await prisma.downloadHistory.updateMany({
        where: {
          requestId: { in: activeChildIds },
          downloadClientId,
          selected: true,
          ...NOT_REMOVED,
        },
        data: { downloadStatus: 'failed', downloadError: errorMessage },
      });

      await prisma.request.updateMany({
        where: { id: { in: activeChildIds }, status: 'downloading', deletedAt: null },
        data: {
          status: 'failed',
          errorMessage: `Series pack download failed: ${errorMessage}`,
          updatedAt: new Date(),
        },
      });

      return {
        success: false,
        completed: true,
        seriesDownloadId,
        progress: progressPercent,
        message: errorMessage,
      };
    }

    // Still in progress — adaptive poll
    const isStalled = info.downloadSpeed === 0
      || progressPercent === (prevProgress ?? -1)
      || progressState === 'paused'
      || progressState === 'queued'
      || progressState === 'checking';

    const stallCount = isStalled ? (prevStallCount ?? 0) + 1 : 0;
    const delay = getBackoffDelay(stallCount);

    await requeueMonitor(payload, delay, progressPercent, stallCount);

    return {
      success: true,
      completed: false,
      seriesDownloadId,
      progress: progressPercent,
      message: 'Series pack download in progress',
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Monitor series pack failed';
    logger.error(`MonitorSeriesPack error: ${errorMessage}`);

    if (errorMessage.includes('not found')) {
      throw error;
    }

    if (isTransientConnectionError(error)) {
      const failureCount = (prevConnectionFailures ?? 0) + 1;
      if (failureCount < MAX_CONNECTION_FAILURES) {
        const delay = getBackoffDelay(failureCount);
        await requeueMonitor(payload, delay, prevProgress, prevStallCount ?? 0, prevPathWaitCount, failureCount);
        return {
          success: true,
          completed: false,
          seriesDownloadId,
          message: `Download client unreachable, retrying in ${delay}s`,
        };
      }
    }

    await prisma.seriesDownload.update({
      where: { id: seriesDownloadId },
      data: { status: 'failed', errorMessage },
    });

    await prisma.request.updateMany({
      where: { id: { in: activeChildIds }, status: 'downloading', deletedAt: null },
      data: {
        status: 'failed',
        errorMessage: `Series pack monitor failed: ${errorMessage}`,
        updatedAt: new Date(),
      },
    });

    throw error;
  }
}

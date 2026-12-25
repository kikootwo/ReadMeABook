/**
 * Component: Download Series Pack Job Processor
 * Documentation: documentation/features/series-pack-download.md
 *
 * Adds a single series-pack torrent or NZB to the configured download client,
 * records a shared DownloadHistory row for every active child Request (so
 * shared-torrent.ts protects the download until all sibling requests finish),
 * and queues monitor_series_pack.
 */

import { DownloadSeriesPackPayload, getJobQueueService } from '../services/job-queue.service';
import { prisma } from '../db';
import { getConfigService } from '../services/config.service';
import { getDownloadClientManager } from '../services/download-client-manager.service';
import { ProwlarrService } from '../integrations/prowlarr.service';
import { getProwlarrConnection } from '../integrations/prowlarr-connection';
import { isMagnetUri, toConfiguredProwlarrUrl } from '../utils/prowlarr-url';
import { RMABLogger } from '../utils/logger';
import { isTransientConnectionError } from '../utils/connection-errors';

const ACTIVE_CHILD_STATUSES = ['pending', 'searching', 'downloading'];

export async function processDownloadSeriesPack(payload: DownloadSeriesPackPayload): Promise<{
  success: boolean;
  seriesDownloadId: string;
  downloadClientId?: string;
  downloadClient?: string;
  message: string;
}> {
  const { seriesDownloadId, torrent, jobId } = payload;
  const logger = RMABLogger.forJob(jobId, 'DownloadSeriesPack');

  const seriesDownload = await prisma.seriesDownload.findUnique({
    where: { id: seriesDownloadId },
    include: {
      requests: {
        where: { deletedAt: null, status: { in: ACTIVE_CHILD_STATUSES } },
        select: { id: true, audiobookId: true, status: true },
      },
    },
  });

  if (!seriesDownload) {
    logger.warn(`SeriesDownload ${seriesDownloadId} not found, skipping`);
    return { success: false, seriesDownloadId, message: 'SeriesDownload not found' };
  }

  if (seriesDownload.status === 'cancelled' || seriesDownload.requests.length === 0) {
    logger.info(`SeriesDownload ${seriesDownloadId} is cancelled or has no active requests, skipping`);
    return { success: true, seriesDownloadId, message: 'Series pack cancelled or empty' };
  }

  if (/^magnet:/i.test(torrent.downloadUrl ?? '') && !isMagnetUri(torrent.downloadUrl)) {
    const errMsg = 'Malformed magnet link for series pack';
    await markPackFailed(seriesDownloadId, seriesDownload.requests.map((r) => r.id), errMsg);
    return { success: false, seriesDownloadId, message: errMsg };
  }

  try {
    await prisma.seriesDownload.update({
      where: { id: seriesDownloadId },
      data: { status: 'downloading', progress: 0 },
    });

    const childIds = seriesDownload.requests.map((r) => r.id);
    await prisma.request.updateMany({
      where: { id: { in: childIds }, deletedAt: null, status: { in: ACTIVE_CHILD_STATUSES } },
      data: { status: 'downloading', progress: 0, updatedAt: new Date() },
    });

    const config = await getConfigService();
    const manager = getDownloadClientManager(config);
    const prowlarr = await getProwlarrConnection();
    const sourceAuth = prowlarr.apiKey
      ? { prowlarrBaseUrl: prowlarr.baseUrl, apiKey: prowlarr.apiKey, serverType: prowlarr.serverType }
      : undefined;

    const isUsenet = ProwlarrService.isNZBResult(torrent);
    const protocol = isUsenet ? 'usenet' : 'torrent';
    const client = await manager.getClientServiceForProtocol(protocol);

    if (!client) {
      throw new Error(`No ${protocol} download client configured. Please add a ${protocol} client in Settings > Download Clients.`);
    }

    const clientConfig = await manager.getClientForProtocol(protocol);
    const category = clientConfig?.category || 'readmeabook';

    const resolvedUrl = toConfiguredProwlarrUrl(torrent.downloadUrl, prowlarr.base, {
      withCredentials: true,
      serverType: prowlarr.serverType,
    }) ?? torrent.downloadUrl;

    logger.info(`Adding series pack "${torrent.title}" to ${client.clientType} for ${childIds.length} book(s)`);

    const { id: downloadClientId, alreadyInClient, infoHash } = await client.addDownload(resolvedUrl, {
      category,
      priority: 'normal',
      sourceAuth,
      ...(protocol === 'usenet' ? { releaseTitle: torrent.title } : {}),
    });

    const torrentHash = client.protocol === 'torrent'
      ? (torrent.infoHash || infoHash || downloadClientId)
      : null;
    const nzbId = client.protocol === 'usenet' ? downloadClientId : null;
    const addedByRmab = !alreadyInClient;

    await prisma.seriesDownload.update({
      where: { id: seriesDownloadId },
      data: {
        status: 'downloading',
        downloadClient: client.clientType,
        downloadClientId,
        torrentHash,
        nzbId,
        addedByRmab,
      },
    });

    const indexerPageUrl = torrent.infoUrl || (torrent.guid?.startsWith('magnet:') ? null : torrent.guid);
    const now = new Date();

    // Create a shared DownloadHistory row for every active child request so shared-torrent.ts
    // holds the torrent/NZB until every child finishes organizing and seeding.
    await prisma.downloadHistory.createMany({
      data: childIds.map((requestId) => ({
        requestId,
        indexerName: torrent.indexer,
        indexerId: torrent.indexerId ?? null,
        downloadClient: client.clientType,
        downloadClientId,
        torrentName: torrent.title,
        torrentHash,
        nzbId,
        torrentSizeBytes: BigInt(Math.max(0, Math.round(torrent.size || 0))),
        magnetLink: torrent.downloadUrl?.startsWith('magnet:') ? torrent.downloadUrl : null,
        torrentUrl: indexerPageUrl ?? null,
        seeders: torrent.seeders ?? null,
        leechers: torrent.leechers ?? null,
        qualityScore: null,
        selected: true,
        downloadStatus: 'downloading',
        addedByRmab,
        startedAt: now,
      })),
    });

    const jobQueue = getJobQueueService();
    await jobQueue.addMonitorSeriesPackJob(
      seriesDownloadId,
      downloadClientId,
      client.clientType,
      10
    );

    logger.info(`Series pack added (${downloadClientId}); monitoring started for ${childIds.length} requests`);

    return {
      success: true,
      seriesDownloadId,
      downloadClientId,
      downloadClient: client.clientType,
      message: 'Series pack download started',
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error adding series pack';
    logger.error(`Failed to add series pack ${seriesDownloadId}: ${errorMessage}`);

    if (!isTransientConnectionError(error)) {
      await markPackFailed(
        seriesDownloadId,
        seriesDownload.requests.map((r) => r.id),
        errorMessage
      );
    }
    throw error;
  }
}

async function markPackFailed(seriesDownloadId: string, childRequestIds: string[], errorMessage: string): Promise<void> {
  await prisma.seriesDownload.update({
    where: { id: seriesDownloadId },
    data: { status: 'failed', errorMessage },
  });
  if (childRequestIds.length > 0) {
    await prisma.request.updateMany({
      where: {
        id: { in: childRequestIds },
        deletedAt: null,
        status: { in: ACTIVE_CHILD_STATUSES },
      },
      data: {
        status: 'failed',
        errorMessage: `Series pack download failed: ${errorMessage}`,
        updatedAt: new Date(),
      },
    });
  }
}

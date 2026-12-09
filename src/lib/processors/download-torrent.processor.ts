/**
 * Component: Download Job Processor
 * Documentation: documentation/phase3/README.md
 */

import { DownloadTorrentPayload, getJobQueueService } from '../services/job-queue.service';
import { prisma } from '../db';
import { getConfigService } from '../services/config.service';
import { getDownloadClientManager } from '../services/download-client-manager.service';
import { ProwlarrService } from '../integrations/prowlarr.service';
import { getProwlarrConnection } from '../integrations/prowlarr-connection';
import { isMagnetUri, toConfiguredProwlarrUrl } from '../utils/prowlarr-url';
import { RMABLogger } from '../utils/logger';
import { isTransientConnectionError } from '../utils/connection-errors';
import { getRequestStopReason, markRequestFailedUnlessStopped, updateRequestUnlessStopped } from '../utils/request-stop-guard';
import { stopCancelledDownload } from '../services/cancelled-download';
import { grabFailedMessage, grabFailureLogLine } from '../utils/grab-failure';
import { addAutoBlock } from '../services/blocklist.service';
import { isLastAttempt, notifyChainEndedFailed, type BullAttempt } from './client-failure';
import {
  DownloadSourceError,
  UnusableDownloadSourceError,
  isRetryableDownloadSourceError,
  type AddDownloadOptions,
  type AddDownloadResult,
  type IDownloadClient,
} from '../interfaces/download-client.interface';

/** Bull's view of this run: attemptsMade > 0 means an earlier attempt failed (a retry). */
export type DownloadAttempt = BullAttempt;

/** Closing notification when the grab of a chain's next release fails for good (#332) */
const CHAIN_GRAB_FAILED = 'Download failed: the next release could not be added to the download client';

/**
 * A held usenet job that waits paused (#329): resumed only when RMAB added that job for an
 * earlier download; someone else's paused job is tracked as it is, with a warning.
 */
async function resumeHeldJob(client: IDownloadClient, id: string, logger: ReturnType<typeof RMABLogger.forJob>): Promise<void> {
  const ours = await prisma.downloadHistory.findFirst({
    where: { downloadClient: client.clientType, addedByRmab: true, OR: [{ downloadClientId: id }, { nzbId: id }] },
    select: { id: true },
  });
  if (!ours) {
    logger.warn(`${client.clientType} job ${id} is paused and RMAB did not add it; resume it in ${client.clientType} to continue the download`);
    return;
  }
  try {
    await client.resumeDownload(id);
    logger.info(`Resumed paused ${client.clientType} job ${id}: RMAB added it for an earlier download (${ours.id})`);
  } catch (error) {
    logger.warn(`Could not resume paused ${client.clientType} job ${id}`, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** An uploaded .torrent's bytes to a torrent client that takes them; any other client fails for good */
async function addUploadedTorrent(client: IDownloadClient, base64: string, options: AddDownloadOptions): Promise<AddDownloadResult> {
  if (client.protocol !== 'torrent' || !client.addTorrentData) {
    throw new Error(`${client.clientType} cannot add a .torrent file`);
  }
  return client.addTorrentData(Buffer.from(base64, 'base64'), options);
}

/**
 * Process download job
 * Routes to appropriate download client based on protocol detection
 * Adds selected result to download client and starts monitoring
 */
export async function processDownloadTorrent(payload: DownloadTorrentPayload, attempt?: DownloadAttempt): Promise<any> {
  const { requestId, audiobook, torrent, alternateTorrents = [], jobId } = payload;
  const logger = RMABLogger.forJob(jobId, 'DownloadTorrent');
  // A retry may follow an add that reached the client before it failed here (timeout)
  const isRetry = (attempt?.attemptsMade ?? 0) > 0;

  // A magnet must be one whitespace-free URI (clients split their URL lists on newlines)
  const candidates = [torrent, ...(alternateTorrents ?? [])].filter((candidate) => {
    if (!candidate) return false;
    const malformed = /^magnet:/i.test(candidate.downloadUrl ?? '') && !isMagnetUri(candidate.downloadUrl);
    if (malformed) {
      logger.warn(`Skipping release with a malformed magnet link: ${candidate.title}`, { indexer: candidate.indexer });
    }
    return !malformed;
  });

  logger.info(`Processing request ${requestId} for "${audiobook.title}"`);
  logger.info(`Selected result: ${torrent.title}`, {
    size: torrent.size,
    seeders: torrent.seeders,
    format: torrent.format,
    indexer: torrent.indexer,
    alternateCount: alternateTorrents.length,
  });

  try {
    // Update request status to downloading, unless it was cancelled or deleted
    // (for example during the search, or between Bull retries): then add nothing
    if (!(await updateRequestUnlessStopped(requestId, { status: 'downloading', progress: 0 }))) {
      logger.info(`Request ${requestId} is cancelled or deleted, not adding a download`);
      return { success: true, message: 'Request cancelled or deleted, download not started', requestId };
    }

    const request = await prisma.request.findUnique({
      where: { id: requestId },
      select: { type: true, user: { select: { plexUsername: true } } },
    });

    const config = await getConfigService();
    const manager = getDownloadClientManager(config);

    // Prowlarr credentials for authenticated proxy-download fetches (fixes 403 for
    // indexers like NZBFinder). The fetcher sends the key only to Prowlarr download hops.
    const prowlarr = await getProwlarrConnection();
    const sourceAuth = prowlarr.apiKey
      ? { prowlarrBaseUrl: prowlarr.baseUrl, apiKey: prowlarr.apiKey, serverType: prowlarr.serverType }
      : undefined;

    // Last temporary (429/5xx) failure, so a later unusable release cannot hide it from Bull's retry
    let lastRetryableError: DownloadSourceError | null = null;

    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      const candidate = candidates[candidateIndex];
      const hasNextCandidate = candidateIndex < candidates.length - 1;
      const isUsenet = ProwlarrService.isNZBResult(candidate);
      const protocol = isUsenet ? 'usenet' : 'torrent';
      const client = await manager.getClientServiceForProtocol(protocol);

      if (!client) {
        throw new Error(`No ${protocol} download client configured. Please add a ${protocol} client in Settings > Download Clients.`);
      }

      const clientConfig = await manager.getClientForProtocol(protocol);
      const category = clientConfig?.category || 'readmeabook';

      logger.info(
        `Trying release ${candidateIndex + 1}/${candidates.length}: ${candidate.title}`,
        { indexer: candidate.indexer, protocol, downloadClient: client.clientType }
      );

      let downloadClientId: string;
      let alreadyInClient: boolean;
      let infoHash: string | undefined;
      let paused: boolean | undefined;
      try {
        const addOptions = {
          category,
          priority: 'normal' as const,
          sourceAuth,
          ...(isRetry ? { retry: true } : {}),
          // SABnzbd matches a job it already holds by the release title (#329)
          ...(protocol === 'usenet' ? { releaseTitle: candidate.title } : {}),
        };
        // An admin-uploaded .torrent (Add Torrent): its bytes, from the job data only, never a candidate field
        ({ id: downloadClientId, alreadyInClient, infoHash, paused } = payload.torrentFile && candidate === torrent
          ? await addUploadedTorrent(client, payload.torrentFile, addOptions)
          : await client.addDownload(
            // Prowlarr links (also ones published on a proxy's address) go to the configured base; others as-is
            toConfiguredProwlarrUrl(candidate.downloadUrl, prowlarr.base, { withCredentials: true, serverType: prowlarr.serverType }) ?? candidate.downloadUrl,
            addOptions
          ));
      } catch (error) {
        if (error instanceof UnusableDownloadSourceError) {
          // This release can't be fetched (bad redirect, malformed magnet, ...): try the next one
          if (error.blocklistReason) {
            // The release itself is unusable (a duplicate whose files are gone): never pick it again
            await addAutoBlock({
              requestId,
              releaseName: candidate.title,
              indexerName: candidate.indexer,
              indexerId: candidate.indexerId,
              source: 'download_fail',
              reason: error.blocklistReason,
              reasonDetail: error.message,
              jobId,
            });
          }
          logger.warn(`${error.message} for "${candidate.title}"${hasNextCandidate ? '; trying next ranked release' : ''}`, {
            indexer: candidate.indexer,
            candidate: candidateIndex + 1,
            candidateCount: candidates.length,
          });
          if (hasNextCandidate) continue;
          throw lastRetryableError ?? error;
        }

        if (!(error instanceof DownloadSourceError)) {
          throw error;
        }

        const contextualError = new DownloadSourceError(
          grabFailedMessage(error, candidate.indexer, candidate.title, prowlarr.serverType),
          error.status,
          error.sourceUrl,
          error,
          error.failure
        );
        // The answering host goes to the job log only, never to the request's message
        logger.warn(grabFailureLogLine(error, prowlarr.serverType), { indexer: candidate.indexer, candidate: candidateIndex + 1 });

        if (!isRetryableDownloadSourceError(error)) {
          throw contextualError;
        }

        lastRetryableError = contextualError;

        logger.warn(
          `${contextualError.message}${hasNextCandidate ? '; trying next ranked release' : ''}`,
          {
            indexer: candidate.indexer,
            upstreamStatus: error.status,
            candidate: candidateIndex + 1,
            candidateCount: candidates.length,
          }
        );

        if (hasNextCandidate) {
          continue;
        }

        throw contextualError;
      }

      if (alreadyInClient && client.protocol === 'usenet') {
        // A duplicate NZB or a retried add: track the job the client already holds
        logger.warn(`"${candidate.title}" is already in ${client.clientType} (${downloadClientId}); tracking that job`);
        if (paused) {
          await resumeHeldJob(client, downloadClientId, logger);
        }
      } else if (alreadyInClient) {
        logger.warn(
          `"${candidate.title}" is already in ${client.clientType} (${downloadClientId}); RMAB will never remove it or its files`
        );
      } else {
        logger.info(`Download added with ID: ${downloadClientId}`);
      }

      // Create DownloadHistory record. Exclude magnet links from the indexer-page fallback.
      const indexerPageUrl = candidate.infoUrl || (candidate.guid?.startsWith('magnet:') ? null : candidate.guid);

      const downloadHistory = await prisma.downloadHistory.create({
        data: {
          requestId,
          indexerName: candidate.indexer,
          indexerId: candidate.indexerId,
          downloadClient: client.clientType,
          downloadClientId,
          torrentName: candidate.title,
          // Set protocol-specific ID fields for backward compatibility
          torrentHash: client.protocol === 'torrent' ? (candidate.infoHash || infoHash || downloadClientId) : undefined,
          nzbId: client.protocol === 'usenet' ? downloadClientId : undefined,
          torrentSizeBytes: candidate.size,
          torrentUrl: indexerPageUrl,
          magnetLink: candidate.downloadUrl,
          seeders: candidate.seeders || 0,
          leechers: candidate.leechers || 0,
          downloadStatus: 'downloading',
          // From the client's own add result: only an explicit "newly added" counts as RMAB's
          addedByRmab: alreadyInClient === false,
          selected: true,
          startedAt: new Date(),
        },
      });

      logger.info(`Created download history record: ${downloadHistory.id}`);

      // A cancel that landed during the add found no download to stop: stop it now
      if ((await getRequestStopReason(requestId)) === 'cancelled') {
        const step = await stopCancelledDownload(requestId);
        logger.info(`Request ${requestId} was cancelled while its download was added: download ${step.outcome} (${step.detail})`);
        return { success: true, message: 'Request cancelled while its download was added', requestId, download: step.outcome };
      }

      // Send grab notification (non-blocking — failures here don't fail the download)
      const jobQueue = getJobQueueService();
      const grabMessage = `${candidate.title} via ${candidate.indexer} (${client.clientType})`;
      await jobQueue.addNotificationJob(
        'request_grabbed',
        requestId,
        audiobook.title,
        audiobook.author,
        request?.user.plexUsername || 'Unknown User',
        grabMessage,
        request?.type
      ).catch((error) => {
        logger.error('Failed to queue grab notification', { error: error instanceof Error ? error.message : String(error) });
      });

      // Trigger monitor download job with initial delay; an automatic grab carries its chain count (#332)
      const monitorArgs = [requestId, downloadHistory.id, downloadClientId, client.clientType, 3] as const; // 3 s before the first check
      if (payload.clientFailures !== undefined) {
        await jobQueue.addMonitorJob(...monitorArgs, undefined, undefined, undefined, undefined, { clientFailures: payload.clientFailures });
      } else {
        await jobQueue.addMonitorJob(...monitorArgs);
      }

      logger.info(`Started monitoring job for request ${requestId} (${client.clientType}, 3s initial delay)`);

      return {
        success: true,
        message: `Download added to ${client.clientType} and monitoring started`,
        requestId,
        downloadHistoryId: downloadHistory.id,
        downloadClientId,
        torrent: {
          title: candidate.title,
          size: candidate.size,
          seeders: candidate.seeders || 0,
          format: candidate.format,
        },
      };
    }

    throw new Error('No release candidates were available to download');
  } catch (error) {
    logger.error(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);

    if (isTransientConnectionError(error) || isRetryableDownloadSourceError(error)) {
      // Connection error — don't mark request as failed yet.
      // Bull will retry this job (3 attempts with exponential backoff).
      // If all retries are exhausted, the global failed handler marks it failed.
      logger.warn(
        isRetryableDownloadSourceError(error)
          ? `All ranked release grabs were temporarily unavailable for request ${requestId}, allowing Bull to retry`
          : `Download client unreachable for request ${requestId}, allowing Bull to retry`
      );
      // The last attempt: the failed handler ends the request failed, so a chain ends here (#332)
      if (isLastAttempt(attempt) && !(await getRequestStopReason(requestId))) {
        await notifyChainEndedFailed(payload.clientFailures, requestId, CHAIN_GRAB_FAILED, logger);
      }
    } else {
      // Permanent error — mark request as failed immediately (a cancel is left in place)
      const marked = await markRequestFailedUnlessStopped(
        requestId,
        error instanceof Error ? error.message : 'Failed to add download to client'
      );
      if (marked && isLastAttempt(attempt)) await notifyChainEndedFailed(payload.clientFailures, requestId, CHAIN_GRAB_FAILED, logger);
    }

    throw error;
  }
}

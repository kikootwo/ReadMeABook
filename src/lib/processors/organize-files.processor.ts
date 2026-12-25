/**
 * Component: Organize Files Job Processor
 * Documentation: documentation/phase3/README.md
 */

import { OrganizeFilesPayload, getJobQueueService } from '../services/job-queue.service';
import path from 'path';
import { prisma } from '../db';
import { getFileOrganizer } from '../utils/file-organizer';
import { RMABLogger } from '../utils/logger';
import { getConfigService } from '../services/config.service';
import { getDownloadClientManager } from '../services/download-client-manager.service';
import { CLIENT_PROTOCOL_MAP, DownloadClientType } from '../interfaces/download-client.interface';
import { PathMapper, PathMappingConfig } from '../utils/path-mapper';
import { generateFilesHash } from '../utils/files-hash';
import { audioFileFormat, splitForeignAudio } from './organize-evidence';
import { fixEpubForKindle, cleanupFixedEpub } from '../utils/epub-fixer';
import { cleanupDirectDownloadSource, cleanupDownloadAfterOrganize, cleanupEbookSource, cleanupSourceAfterOrganize } from './organize-cleanup';
import {
  audioEvidence,
  deleteMayFollow,
  deleteMayFollowFor,
  downloadCleanupKind,
  ebookEvidence as buildEbookEvidence,
  reportImportStatus,
} from './organize-evidence';
import { getAudibleService } from '../integrations/audible.service';
import { addAutoBlock } from '../services/blocklist.service';
import { updateRequestUnlessStopped } from '../utils/request-stop-guard';
import { COMPLETED_STATUSES } from '../constants/request-statuses';
import { createMergeProgressReporter } from '../utils/merge-progress';
import { createAudibleDetailsLoader, readMetadataTaggingEnabled, resolveTagDetails } from './organize-tag-details';
import { readImportLibrarySettings, recordLinkOutcome, refuseLinkedImport } from './organize-library-placement';
import { applyPostImportCategory } from './post-import-category';
import { triggerScanAfterImport } from './post-import-scan';
import { preferredEbookFile } from '../utils/import-inventory';
import { findEbookOnDisk } from '../utils/ebook-on-disk';
import { recordEbookPlacement } from '../utils/ebook-placement';
import { relinkParentlessEbookRequest } from '../services/request-delete-children';
import { refreshDiscordRequestCards } from '../services/discord/discord-runtime';

/** What the import queue knows about this run of the job (#679) */
export interface ImportRun {
  /** An earlier run of this same job claimed the request and did not finish: claim again whatever its status became */
  claimedBefore?: boolean;
  /** Record in the job's own data that it has claimed its request (kept across a kill, a stall rerun and a Bull retry) */
  markClaimed?: () => Promise<void>;
  /** Clear that record once the request is delivered: a later run of the job keeps the completed-status test */
  markDelivered?: () => Promise<void>;
}

/** Clear the job's claim record after delivery; a failed write only warns, the import is done */
async function recordDelivered(run: ImportRun, requestId: string, jobId: string | undefined, logger: RMABLogger): Promise<void> {
  if (!run.markDelivered) return;
  try {
    await run.markDelivered();
  } catch (markError) {
    logger.warn(`Could not record in job ${jobId} that request ${requestId} is delivered (${markError instanceof Error ? markError.message : String(markError)}); a rerun of this job would import it again`);
  }
}

/**
 * Inspect SeriesDownload sibling state for a request that just finished organizing:
 * - `siblingsPending`: true while any sibling is still active or failed (awaiting retry)
 * - `packCleanupVerified`: true when this is the last sibling of a completed pack with no unmatched folders
 */
async function checkSeriesPackSiblings(requestId: string): Promise<{
  siblingsPending: boolean;
  packCleanupVerified: boolean;
}> {
  const row = await prisma.request.findUnique({
    where: { id: requestId },
    select: { seriesDownloadId: true },
  });
  if (!row?.seriesDownloadId) {
    return { siblingsPending: false, packCleanupVerified: false };
  }
  const siblingCount = await prisma.request.count({
    where: {
      seriesDownloadId: row.seriesDownloadId,
      id: { not: requestId },
      deletedAt: null,
      status: { in: ['pending', 'downloading', 'processing', 'awaiting_import', 'failed'] },
    },
  });
  if (siblingCount > 0) {
    return { siblingsPending: true, packCleanupVerified: false };
  }
  const pack = await prisma.seriesDownload.findUnique({
    where: { id: row.seriesDownloadId },
    select: { status: true, splitSummary: true },
  });
  const unmatched = (pack?.splitSummary as { unmatchedFolders?: unknown[] } | null)?.unmatchedFolders;
  const hasUnmatched = Array.isArray(unmatched) && unmatched.length > 0;
  return {
    siblingsPending: false,
    packCleanupVerified: pack?.status === 'completed' && !hasUnmatched,
  };
}

/**
 * Process organize files job
 * Moves completed downloads to media library in proper directory structure
 * Handles both audiobook and ebook request types with appropriate branching
 */
export async function processOrganizeFiles(payload: OrganizeFilesPayload, run: ImportRun = {}): Promise<any> {
  const { requestId, audiobookId, downloadPath, jobId, cleanupSource, selectedFiles, downloadHistoryId } = payload;

  const logger = RMABLogger.forJob(jobId, 'OrganizeFiles');

  logger.info(`Processing request ${requestId}`);
  logger.info(`Download path: ${downloadPath}`);

  try {
    // Fetch request to determine type
    const request = await prisma.request.findUnique({
      where: { id: requestId },
      include: {
        user: { select: { plexUsername: true } },
      },
    });

    if (!request) {
      throw new Error(`Request ${requestId} not found`);
    }

    const requestType = request.type || 'audiobook'; // Default to audiobook for backward compatibility
    logger.info(`Request type: ${requestType}`);

    // Branch based on request type
    if (requestType === 'ebook') {
      return await processEbookOrganization(payload, request, logger);
    }

    // Continue with audiobook organization flow
    // Update request status to processing (download is complete, now organizing),
    // unless the user cancelled or deleted it while this job waited in the queue, or
    // another import already delivered it (a second job for the same request, #629). A job that
    // claimed the request on an earlier run that did not finish imports whatever the status became (#679)
    const claimStatus = run.claimedBefore ? undefined : { notIn: COMPLETED_STATUSES };
    if (!(await updateRequestUnlessStopped(requestId, { status: 'processing', progress: 100 }, claimStatus))) {
      // Only picks which "not imported" message to give: a failed read must not reach the catch below, which would mark the request failed
      let current: { status: string; deletedAt: Date | null } | null;
      try {
        current = await prisma.request.findUnique({ where: { id: requestId }, select: { status: true, deletedAt: true } });
      } catch (readError) {
        logger.warn(`Request ${requestId} was not claimed and its status could not be read (${readError instanceof Error ? readError.message : String(readError)}), not importing`);
        return { success: true, message: 'Request cancelled or deleted, not imported', requestId };
      }
      if (current && !current.deletedAt && (COMPLETED_STATUSES as readonly string[]).includes(current.status)) {
        logger.info(`Request ${requestId} is already imported (${current.status}), not importing again; post-import steps not repeated`);
        return { success: true, message: 'Request already imported, not imported again', requestId };
      }
      logger.info(`Request ${requestId} is cancelled or deleted, not importing`);
      return { success: true, message: 'Request cancelled or deleted, not imported', requestId };
    }
    if (run.claimedBefore) {
      logger.info(`Request ${requestId} was claimed by an earlier run of this import that did not finish; importing again`);
    } else if (run.markClaimed) {
      // Before any file is touched: a run cut short after this point is this import's own, not a second import
      try {
        await run.markClaimed();
      } catch (markError) {
        logger.warn(`Could not record in job ${jobId} that it claimed request ${requestId} (${markError instanceof Error ? markError.message : String(markError)}); if this run is cut short, its rerun will not import a request that has since become downloaded or available`);
      }
    }

    // Get audiobook details
    const audiobook = await prisma.audiobook.findUnique({
      where: { id: audiobookId },
    });

    if (!audiobook) {
      throw new Error(`Audiobook ${audiobookId} not found`);
    }

    logger.info(`Organizing: ${audiobook.title} by ${audiobook.author}`);

    // Fetch missing metadata from AudibleCache if needed
    // Year and narrator can both be part of path templates
    let year = audiobook.year || undefined;
    let narrator = audiobook.narrator || undefined;

    logger.info(`Initial metadata from audiobook record: year=${year || 'null'}, narrator=${narrator || 'null'}`);

    // Try to enrich missing metadata from AudibleCache
    if (audiobook.audibleAsin && (!year || !narrator)) {
      logger.info(`Missing metadata, attempting to fetch from AudibleCache for ASIN: ${audiobook.audibleAsin}`);

      const audibleCache = await prisma.audibleCache.findUnique({
        where: { asin: audiobook.audibleAsin },
        select: { releaseDate: true, narrator: true },
      });

      if (audibleCache) {
        const updates: { year?: number; narrator?: string } = {};

        // Extract year from releaseDate if missing
        if (!year && audibleCache.releaseDate) {
          year = new Date(audibleCache.releaseDate).getFullYear();
          updates.year = year;
          logger.info(`Extracted year ${year} from AudibleCache releaseDate`);
        }

        // Get narrator if missing
        if (!narrator && audibleCache.narrator) {
          narrator = audibleCache.narrator;
          updates.narrator = narrator;
          logger.info(`Got narrator "${narrator}" from AudibleCache`);
        }

        // Update audiobook record with enriched data for future use
        if (Object.keys(updates).length > 0) {
          await prisma.audiobook.update({
            where: { id: audiobookId },
            data: updates,
          });
          logger.info(`Updated audiobook record with enriched metadata`);
        }
      } else {
        logger.info(`No AudibleCache entry found for ASIN ${audiobook.audibleAsin}`);
      }
    }

    // Enrich missing series data from Audnexus (safety net for records created without series)
    let series = audiobook.series || undefined;
    let seriesPart = audiobook.seriesPart || undefined;

    // At most one Audible details lookup per import, shared with the metadata tags below
    const loadAudibleDetails = createAudibleDetailsLoader(audiobook.audibleAsin, { fillSeries: !series });

    if (audiobook.audibleAsin && !series) {
      try {
        logger.info(`Missing series data, fetching from Audnexus for ASIN: ${audiobook.audibleAsin}`);
        const audnexusData = await loadAudibleDetails();

        if (audnexusData) {
          const updates: Record<string, any> = {};

          if (audnexusData.series) {
            series = audnexusData.series;
            updates.series = series;
            logger.info(`Got series "${series}" from Audible`);
          }
          if (audnexusData.seriesPart) {
            seriesPart = audnexusData.seriesPart;
            updates.seriesPart = seriesPart;
            logger.info(`Got seriesPart "${seriesPart}" from Audible`);
          }
          if (audnexusData.seriesAsin) {
            updates.seriesAsin = audnexusData.seriesAsin;
          }
          // Also backfill year/narrator if still missing
          if (!year && audnexusData.releaseDate) {
            const releaseYear = new Date(audnexusData.releaseDate).getFullYear();
            if (!isNaN(releaseYear)) {
              year = releaseYear;
              updates.year = year;
              logger.info(`Got year ${year} from Audnexus`);
            }
          }
          if (!narrator && audnexusData.narrator) {
            narrator = audnexusData.narrator;
            updates.narrator = narrator;
            logger.info(`Got narrator "${narrator}" from Audnexus`);
          }

          if (Object.keys(updates).length > 0) {
            await prisma.audiobook.update({
              where: { id: audiobookId },
              data: updates,
            });
            logger.info(`Updated audiobook record with Audnexus metadata`);
          }
        }
      } catch (error) {
        // Non-fatal: missing series won't block organization, just degrades path quality
        logger.warn(`Failed to fetch Audnexus data for ASIN ${audiobook.audibleAsin}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    logger.info(`Final metadata for path organization: year=${year || 'null'}, narrator=${narrator || 'null'}, series=${series || 'null'}, seriesPart=${seriesPart || 'null'}`);

    // One read of the tagging switch: the tag details lookup and the organizer both use it
    // Placement and metadata (Audiobookshelf: copy or hard link; tags, metadata.opf or none)
    const library = await readImportLibrarySettings(await readMetadataTaggingEnabled(logger), logger);
    const metadataTaggingEnabled = library.tagging;
    // Started now, awaited just before organize(): the setup below does not wait on Audible.
    // The no-op handler keeps a rejection from going unhandled if that setup throws first.
    const tagDetailsPending = resolveTagDetails(audiobook.description, loadAudibleDetails, metadataTaggingEnabled || library.opf, logger);
    tagDetailsPending.catch(() => undefined);

    // Get file organizer (reads media_dir from database config)
    const organizer = await getFileOrganizer();

    // Byte-compare existing library files only when a delete will depend on it
    const compareExisting = await deleteMayFollow(requestId, downloadPath, downloadHistoryId, cleanupSource);

    // Read path template from configuration
    const templateConfig = await prisma.configuration.findUnique({
      where: { key: 'audiobook_path_template' },
    });
    const template = templateConfig?.value || '{author}/{title} {asin}';

    // Read file rename configuration
    const fileRenameEnabledConfig = await prisma.configuration.findUnique({
      where: { key: 'file_rename_enabled' },
    });
    const fileRenameTemplateConfig = await prisma.configuration.findUnique({
      where: { key: 'file_rename_template' },
    });
    const renameConfig = {
      enabled: fileRenameEnabledConfig?.value === 'true',
      template: fileRenameTemplateConfig?.value || '{title}',
    };

    const tagDetails = await tagDetailsPending;

    // Organize files (pass template, logger, and rename config to file organizer). The merge's
    // progress is saved on the request; settle() waits for the final 100 before anything follows
    // (a failed 100 is issued once more; if that fails too, the percent shows until the request leaves processing)
    const mergeProgress = createMergeProgressReporter(requestId, logger);
    const result = await organizer.organize(
      downloadPath,
      {
        title: audiobook.title,
        author: audiobook.author,
        narrator,
        coverArtUrl: audiobook.coverArtUrl || undefined,
        asin: audiobook.audibleAsin || undefined,
        year,
        series,
        seriesPart,
        ...tagDetails,
      },
      template,
      jobId ? { jobId, context: 'FileOrganizer' } : undefined,
      renameConfig,
      selectedFiles,
      {
        compareExisting,
        metadataTaggingEnabled,
        stopInPlaceDiscLayout: !downloadHistoryId && typeof cleanupSource === 'boolean',
        onMergeProgress: (percent) => mergeProgress.report(percent),
        filePlacement: library.placement,
        writeOpf: library.opf,
      }
    ).finally(() => mergeProgress.settle());

    // Hard link only refused the book: a client download waits in `warn` for Retry, a manual or bulk import fails
    if (result.linkRefused) {
      const manual = !downloadHistoryId && typeof cleanupSource === 'boolean';
      return await refuseLinkedImport(requestId, { ...result, linkRefused: result.linkRefused }, manual, logger);
    }
    if (!result.success) {
      throw new Error(`File organization failed: ${result.errors.join(', ')}`);
    }

    logger.info(`Successfully moved ${result.filesMovedCount} files to ${result.targetPath}`);
    await recordLinkOutcome(result, audiobook.title, logger);

    const coercionConfig = await prisma.configuration.findUnique({
      where: { key: 'plex_format_coercion_enabled' },
    });
    const coercionEnabled = coercionConfig?.value !== 'false';

    // Files the library already held with different content ('differs') are not
    // this import's: coercion never renames them and the hash leaves them out
    const { owned: ownedAudio, foreign: foreignAudio } = splitForeignAudio(result.audioFiles, result.records);
    let importedAudio = ownedAudio;

    if (coercionEnabled && importedAudio.length > 0) {
      try {
        const { coerceToPlexCompatible, coercibleTargets } = await import('../utils/format-coercion');
        // Only files holding this import's content are renamed; other library files are never
        // touched. Every organized file still counts as an .m4a sibling.
        const records = result.records ?? [];
        const coercion = await coerceToPlexCompatible(result.audioFiles, coercibleTargets(records), logger);
        if (coercion.renamed.length > 0) {
          logger.info(`Plex format coercion: renamed ${coercion.renamed.length} file(s)`);
          const renamedTo = new Map(coercion.renamed.map((r) => [r.from, r.to]));
          importedAudio = importedAudio.map((file) => renamedTo.get(file) ?? file);
          for (const record of records) {
            record.target = renamedTo.get(record.target) ?? record.target;
          }
        }
        coercion.warnings.forEach(w => logger.warn(`Plex format coercion: ${w}`));
      } catch (err) {
        logger.warn(`Plex format coercion failed (non-fatal): ${err instanceof Error ? err.message : 'unknown'}`);
      }
    }
    result.audioFiles = [...importedAudio, ...foreignAudio];

    // Hash of this import's audio, after coercion (library matching, and the
    // evidence an admin delete checks before removing the folder)
    const filesHash = generateFilesHash(importedAudio);
    if (filesHash) {
      logger.info(`Generated files hash: ${filesHash.substring(0, 16)}... (${importedAudio.length} audio files)`);
    }

    // Update audiobook record with file path, hash, format, and status
    await prisma.audiobook.update({
      where: { id: audiobookId },
      data: {
        filePath: result.targetPath,
        filesHash: filesHash || null,
        fileFormat: audioFileFormat(importedAudio.length > 0 ? importedAudio : result.audioFiles),
        status: 'completed',
        completedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    const evidence = audioEvidence(result);
    const partialMessage = reportImportStatus(evidence, logger);

    // Update request to downloaded (green status, waiting for Plex scan)
    await prisma.request.update({
      where: { id: requestId },
      data: {
        status: 'downloaded',
        progress: 100,
        errorMessage: partialMessage,
        completedAt: new Date(),
        updatedAt: new Date(),
      },
    });
    // Delivered: a later run of this job (a kill in the steps below, a stall replay that starts after
    // this copy finished) is refused as "already imported" instead of importing again (#679)
    await recordDelivered(run, requestId, jobId, logger);

    // Discord cards show "Downloaded" (bot running only; background, never awaited)
    refreshDiscordRequestCards(requestId);

    // If this request came from a series pack and sibling books are still waiting/importing/retrying,
    // defer post-import category moves (qBittorrent Auto TMM would relocate the folder!) and
    // download cleanup until the last sibling finishes.
    const { siblingsPending: seriesPackSiblingsPending, packCleanupVerified } =
      await checkSeriesPackSiblings(requestId);
    if (seriesPackSiblingsPending) {
      logger.info('Deferring post-import category and download cleanup while series pack siblings finish');
    } else {
      // Apply post-import category to torrent client if configured
      await applyPostImportCategory(requestId, logger);
    }

    logger.info(`Request ${requestId} completed successfully - status: downloaded`, {
      success: true,
      message: 'Files organized successfully',
      requestId,
      audiobookId,
      targetPath: result.targetPath,
      filesCount: result.filesMovedCount,
      audioFiles: result.audioFiles,
      coverArt: result.coverArtFile,
      errors: result.errors,
    });

    // Create ebook request if ebook downloads enabled (for audiobook requests only)
    // This replaces the old inline ebook sidecar download
    await createEbookRequestIfEnabled(requestId, audiobook, request.userId, result.targetPath, logger);

    // Trigger filesystem scan if enabled (Plex or Audiobookshelf)
    await triggerScanAfterImport('audiobook', logger);

    const configService = getConfigService();

    // Cleanup downloads if configured (uses IDownloadClient.postProcess for client-specific cleanup)
    if (!seriesPackSiblingsPending) {
      await cleanupDownloadAfterOrganize({
        requestId,
        downloadPath,
        downloadHistoryId,
        targetPath: result.targetPath,
        evidence,
        configService,
        jobId,
        logger,
        packCleanupVerified,
      });
    }

    // Cleanup source files if requested (manual import feature)
    if (cleanupSource) {
      await cleanupSourceAfterOrganize(downloadPath, result.targetPath, configService, jobId, logger, evidence, selectedFiles);
    }

    return {
      success: true,
      message: 'Files organized successfully',
      requestId,
      audiobookId,
      targetPath: result.targetPath,
      filesCount: result.filesMovedCount,
      audioFiles: result.audioFiles,
      coverArt: result.coverArtFile,
      errors: result.errors,
    };
  } catch (error) {
    logger.error(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);

    const rawErrorMessage = error instanceof Error ? error.message : 'File organization failed';

    // Manual imports pass cleanupSource true, bulk imports false; download jobs
    // leave it unset (dropped from the JSON payload), including jobs queued
    // before downloadHistoryId existed. A manual or bulk import's folder, file
    // selection and cleanup choice exist only in this payload, and the import
    // retry path would re-queue the request's last client download instead, so
    // these fail once with a message telling the admin to re-run them.
    const isManualImport = !downloadHistoryId && typeof cleanupSource === 'boolean';
    const isClientDownload = !isManualImport;
    const detail = rawErrorMessage
      .replace(/^(File|Ebook) organization failed:\s*/, '')
      .replace(/[.\s]+$/, '');
    const errorMessage = isClientDownload
      ? rawErrorMessage
      : `Import from ${downloadPath} did not complete: ${detail}. Fix the folder and run the import again.`;

    if (isManualImport) {
      await prisma.request.update({
        where: { id: requestId },
        data: { status: 'failed', errorMessage, updatedAt: new Date() },
      });

      const failedRequest = await prisma.request.findUnique({
        where: { id: requestId },
        include: { audiobook: true, user: { select: { plexUsername: true } } },
      });
      if (failedRequest?.audiobook) {
        await getJobQueueService().addNotificationJob(
          'request_error',
          failedRequest.id,
          failedRequest.audiobook.title,
          failedRequest.audiobook.author,
          failedRequest.user?.plexUsername || 'Unknown User',
          'Import did not complete. Check the selected folder and run the import again.'
        ).catch((notifyError) => {
          logger.error('Failed to queue notification', { error: notifyError instanceof Error ? notifyError.message : String(notifyError) });
        });
      }

      // Returned, not thrown: a queue retry would re-run the import and send
      // another notification for the same failure.
      return { success: false, message: errorMessage, requestId };
    }

    // Check if this is a retryable error (transient filesystem issues or no files found)
    // These errors may resolve on retry (e.g., files still being extracted, permissions being set)
    const isRetryableError =
      rawErrorMessage.includes('No audiobook files found') ||
      rawErrorMessage.includes('No ebook files found') ||  // Ebook equivalent of above
      rawErrorMessage.includes('ENOENT') || // File/directory not found
      rawErrorMessage.includes('no such file or directory') ||
      rawErrorMessage.includes('EACCES') || // Permission denied (might be temporary)
      rawErrorMessage.includes('EPERM');    // Operation not permitted (might be temporary)

    if (isRetryableError) {
      // Get current request to check retry count
      const currentRequest = await prisma.request.findFirst({
        where: {
          id: requestId,
          deletedAt: null,
        },
        select: { importAttempts: true, maxImportRetries: true },
      });

      if (!currentRequest) {
        throw new Error('Request not found or deleted');
      }

      const newAttempts = currentRequest.importAttempts + 1;

      if (newAttempts < currentRequest.maxImportRetries) {
        // Still have retries left - queue for re-import
        logger.warn(`Retryable error for request ${requestId}, queueing for retry (attempt ${newAttempts}/${currentRequest.maxImportRetries})`);

        // Re-query download client for fresh path (content_path may have been updated since handoff)
        try {
          const downloadHistory = await prisma.downloadHistory.findFirst({
            where: { requestId },
            orderBy: { createdAt: 'desc' },
          });

          if (downloadHistory?.downloadClientId && downloadHistory?.downloadClient && downloadHistory.downloadClient !== 'direct') {
            const configService = getConfigService();
            const dlManager = getDownloadClientManager(configService);
            const dlProtocol = CLIENT_PROTOCOL_MAP[downloadHistory.downloadClient as DownloadClientType];

            if (dlProtocol) {
              const dlClient = await dlManager.getClientServiceForProtocol(dlProtocol);
              if (dlClient) {
                const freshInfo = await dlClient.getDownload(downloadHistory.downloadClientId);
                if (freshInfo?.downloadPath && freshInfo.downloadPath !== downloadPath) {
                  // Apply path mapping and update stored path
                  const clientConfig = await dlManager.getClientForProtocol(dlProtocol);
                  const pathMappingConfig: PathMappingConfig = clientConfig?.remotePathMappingEnabled
                    ? { enabled: true, remotePath: clientConfig.remotePath || '', localPath: clientConfig.localPath || '' }
                    : { enabled: false, remotePath: '', localPath: '' };
                  const freshPath = PathMapper.transform(freshInfo.downloadPath, pathMappingConfig);

                  logger.info(`Download client returned updated path: ${freshPath} (was: ${downloadPath})`);
                  await prisma.downloadHistory.update({
                    where: { id: downloadHistory.id },
                    data: { downloadPath: freshPath },
                  });
                }
              }
            }
          }
        } catch (refreshError) {
          logger.warn(`Failed to refresh download path: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`);
        }

        await prisma.request.update({
          where: { id: requestId },
          data: {
            status: 'awaiting_import',
            importAttempts: newAttempts,
            lastImportAt: new Date(),
            errorMessage: `${errorMessage}. Retry ${newAttempts}/${currentRequest.maxImportRetries}`,
            updatedAt: new Date(),
          },
        });

        return {
          success: false,
          message: 'Retryable error detected, queued for re-import',
          requestId,
          attempts: newAttempts,
          maxRetries: currentRequest.maxImportRetries,
        };
      } else {
        // Max retries exceeded - move to warn status
        logger.warn(`Max retries (${currentRequest.maxImportRetries}) exceeded for request ${requestId}, moving to warn status`);

        const warnMessage = `${errorMessage}. Max retries (${currentRequest.maxImportRetries}) exceeded. Manual retry available.`;

        await prisma.request.update({
          where: { id: requestId },
          data: {
            status: 'warn',
            importAttempts: newAttempts,
            errorMessage: warnMessage,
            updatedAt: new Date(),
          },
        });

        // Auto-block the selected release on this request's blocklist so the
        // next search won't pick it again. Terminal warn only — never on retry.
        // Substring matching on errorMessage is intentional: the throw strings
        // live in file-organizer.ts and are stable today.
        const selectedDownload = await prisma.downloadHistory.findFirst({
          where: { requestId, selected: true },
          orderBy: { createdAt: 'desc' },
        });
        if (selectedDownload?.torrentName) {
          const blockReason = errorMessage.includes('No audiobook files found')
            ? 'No audiobook files found'
            : errorMessage.includes('No ebook files found')
              ? 'No ebook files found'
              : 'Organize failed';
          await addAutoBlock({
            requestId,
            releaseName: selectedDownload.torrentName,
            releaseHash: selectedDownload.torrentHash ?? selectedDownload.nzbId ?? null,
            indexerName: selectedDownload.indexerName ?? null,
            indexerId: selectedDownload.indexerId ?? null,
            source: 'organize_fail',
            reason: blockReason,
            reasonDetail: errorMessage,
            downloadHistoryId: selectedDownload.id,
            jobId,
          });
        }

        // Send notification for request failure
        const request = await prisma.request.findUnique({
          where: { id: requestId },
          include: {
            audiobook: true,
            user: { select: { plexUsername: true } },
          },
        });

        if (request) {
          const jobQueue = getJobQueueService();
          await jobQueue.addNotificationJob(
            'request_error',
            request.id,
            request.audiobook.title,
            request.audiobook.author,
            request.user.plexUsername || 'Unknown User',
            warnMessage
          ).catch((error) => {
            logger.error('Failed to queue notification', { error: error instanceof Error ? error.message : String(error) });
          });
        }

        return {
          success: false,
          message: 'Max import retries exceeded, manual intervention required',
          requestId,
          attempts: newAttempts,
          maxRetries: currentRequest.maxImportRetries,
        };
      }
    } else {
      // Other error - fail immediately
      await prisma.request.update({
        where: { id: requestId },
        data: {
          status: 'failed',
          errorMessage,
          updatedAt: new Date(),
        },
      });

      // Send notification for request failure
      const request = await prisma.request.findUnique({
        where: { id: requestId },
        include: {
          audiobook: true,
          user: { select: { plexUsername: true } },
        },
      });

      if (request) {
        const jobQueue = getJobQueueService();
        await jobQueue.addNotificationJob(
          'request_error',
          request.id,
          request.audiobook.title,
          request.audiobook.author,
          request.user.plexUsername || 'Unknown User',
          errorMessage
        ).catch((error) => {
          logger.error('Failed to queue notification', { error: error instanceof Error ? error.message : String(error) });
        });
      }

      throw error;
    }
  }
}

// =========================================================================
// EBOOK-SPECIFIC ORGANIZATION
// =========================================================================

/**
 * Process ebook organization (simplified flow compared to audiobooks)
 * - No metadata tagging
 * - No cover art download
 * - No files hash generation
 * - Sends "available" notification at downloaded state (terminal for ebooks)
 */
async function processEbookOrganization(
  payload: OrganizeFilesPayload,
  request: { id: string; userId: string; type: string; user: { plexUsername: string | null } },
  logger: RMABLogger
): Promise<any> {
  const { requestId, audiobookId, downloadPath, jobId, cleanupSource, selectedFiles, downloadHistoryId } = payload;

  logger.info(`Processing ebook organization for request ${requestId}`);

  // A Manual Import names the ebook files it selected in the folder: import the preferred
  // one of those, not whatever a walk of the whole folder finds first (#278)
  let ebookSource = downloadPath;
  if (selectedFiles && selectedFiles.length > 0) {
    const chosen = preferredEbookFile(selectedFiles);
    if (!chosen) {
      throw new Error('No ebook files found in download (none of the selected files is an ebook)');
    }
    ebookSource = path.join(downloadPath, chosen);
    logger.info(`Importing the selected ebook file: ${chosen}`);
  }

  // Update request status to processing, unless it was cancelled or deleted meanwhile
  if (!(await updateRequestUnlessStopped(requestId, { status: 'processing', progress: 100 }))) {
    logger.info(`Request ${requestId} is cancelled or deleted, not importing`);
    return { success: true, message: 'Request cancelled or deleted, not imported', requestId };
  }

  // Get book details (works for both audiobooks and ebooks)
  const book = await prisma.audiobook.findUnique({
    where: { id: audiobookId },
  });

  if (!book) {
    throw new Error(`Book ${audiobookId} not found`);
  }

  logger.info(`Organizing ebook: ${book.title} by ${book.author}`);

  // Fetch missing metadata from AudibleCache (same pattern as audiobooks)
  // Year, narrator, series, seriesPart can all be part of path templates
  let year = book.year || undefined;
  let narrator = book.narrator || undefined;
  let series = book.series || undefined;
  let seriesPart = book.seriesPart || undefined;

  logger.info(`Initial metadata from book record: year=${year || 'null'}, narrator=${narrator || 'null'}, series=${series || 'null'}`);

  // Try to enrich missing metadata from AudibleCache
  if (book.audibleAsin && (!year || !narrator)) {
    logger.info(`Missing metadata, attempting to fetch from AudibleCache for ASIN: ${book.audibleAsin}`);

    const audibleCache = await prisma.audibleCache.findUnique({
      where: { asin: book.audibleAsin },
      select: { releaseDate: true, narrator: true, },
    });

    if (audibleCache) {
      const updates: { year?: number; narrator?: string } = {};

      // Extract year from releaseDate if missing
      if (!year && audibleCache.releaseDate) {
        year = new Date(audibleCache.releaseDate).getFullYear();
        updates.year = year;
        logger.info(`Extracted year ${year} from AudibleCache releaseDate`);
      }

      // Get narrator if missing
      if (!narrator && audibleCache.narrator) {
        narrator = audibleCache.narrator;
        updates.narrator = narrator;
        logger.info(`Got narrator "${narrator}" from AudibleCache`);
      }

      // Update book record with enriched data for future use
      if (Object.keys(updates).length > 0) {
        await prisma.audiobook.update({
          where: { id: audiobookId },
          data: updates,
        });
        logger.info(`Updated book record with enriched metadata`);
      }
    } else {
      logger.info(`No AudibleCache entry found for ASIN ${book.audibleAsin}`);
    }
  }

  // Enrich missing series data from Audnexus (safety net for records created without series)
  if (book.audibleAsin && !series) {
    try {
      logger.info(`Missing series data for ebook, fetching from Audnexus for ASIN: ${book.audibleAsin}`);
      const audibleService = getAudibleService();
      const audnexusData = await audibleService.getAudiobookDetails(book.audibleAsin);

      if (audnexusData) {
        const updates: Record<string, any> = {};

        if (audnexusData.series) {
          series = audnexusData.series;
          updates.series = series;
          logger.info(`Got series "${series}" from Audible`);
        }
        if (audnexusData.seriesPart) {
          seriesPart = audnexusData.seriesPart;
          updates.seriesPart = seriesPart;
          logger.info(`Got seriesPart "${seriesPart}" from Audible`);
        }
        if (audnexusData.seriesAsin) {
          updates.seriesAsin = audnexusData.seriesAsin;
        }
        if (!year && audnexusData.releaseDate) {
          const releaseYear = new Date(audnexusData.releaseDate).getFullYear();
          if (!isNaN(releaseYear)) {
            year = releaseYear;
            updates.year = year;
            logger.info(`Got year ${year} from Audnexus`);
          }
        }
        if (!narrator && audnexusData.narrator) {
          narrator = audnexusData.narrator;
          updates.narrator = narrator;
          logger.info(`Got narrator "${narrator}" from Audnexus`);
        }

        if (Object.keys(updates).length > 0) {
          await prisma.audiobook.update({
            where: { id: audiobookId },
            data: updates,
          });
          logger.info(`Updated book record with Audnexus metadata`);
        }
      }
    } catch (error) {
      logger.warn(`Failed to fetch Audnexus data for ASIN ${book.audibleAsin}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  logger.info(`Final metadata for path organization: year=${year || 'null'}, narrator=${narrator || 'null'}, series=${series || 'null'}, seriesPart=${seriesPart || 'null'}`);

  // Check if this is an indexer download (needs to keep source for seeding).
  // Decided from the download that queued this job, never the request's newest
  // row: a manual import has no download of its own.
  const downloadHistory = downloadHistoryId
    ? await prisma.downloadHistory.findUnique({ where: { id: downloadHistoryId } })
    : null;
  const isIndexerDownload = downloadHistory?.downloadClient !== 'direct';
  logger.info(`Download source: ${downloadHistory?.downloadClient || 'unknown'} (indexer download: ${isIndexerDownload})`);

  // Get file organizer and ebook-specific template (falls back to audiobook template)
  const organizer = await getFileOrganizer();
  const ebookTemplateConfig = await prisma.configuration.findUnique({
    where: { key: 'ebook_path_template' },
  });
  let template: string;
  if (ebookTemplateConfig?.value) {
    template = ebookTemplateConfig.value;
  } else {
    const audiobookTemplateConfig = await prisma.configuration.findUnique({
      where: { key: 'audiobook_path_template' },
    });
    template = audiobookTemplateConfig?.value || '{author}/{title} {asin}';
  }

  // Check if Kindle EPUB fix is needed
  let effectiveDownloadPath = ebookSource;
  let fixedEpubPath: string | null = null;
  // Request note when a Kindle-fixed copy failed its read-back check (the original is imported)
  let kindleFixNote: string | null = null;

  // Detect the actual EPUB file path (handles both single file and directory downloads)
  const epubFilePath = await detectEpubFilePath(ebookSource);

  // Only apply Kindle fix for EPUB files when enabled
  if (epubFilePath) {
    const configService = getConfigService();
    const kindleFixEnabled = await configService.get('ebook_kindle_fix_enabled');

    if (kindleFixEnabled === 'true') {
      logger.info('Kindle EPUB fix enabled - applying compatibility fixes');

      const tempDir = process.env.TEMP_DIR || '/tmp/readmeabook';
      const fixResult = await fixEpubForKindle(
        epubFilePath,
        tempDir,
        jobId ? { jobId, context: 'EpubFixer' } : undefined
      );

      if (fixResult.success && fixResult.outputPath) {
        fixedEpubPath = fixResult.outputPath;
        effectiveDownloadPath = fixResult.outputPath;
        logger.info(`Using fixed EPUB: ${fixResult.outputPath}`);

        // Log fixes applied
        const { encodingFixes, bodyIdLinkFixes, languageFix, strayImgFixes } = fixResult.fixesApplied;
        const totalFixes = encodingFixes + bodyIdLinkFixes + (languageFix ? 1 : 0) + strayImgFixes;
        if (totalFixes > 0) {
          logger.info(`Kindle fixes applied: encoding=${encodingFixes}, bodyIdLinks=${bodyIdLinkFixes}, language=${languageFix}, strayImages=${strayImgFixes}`);
        }
      } else {
        // Fix failed - continue with original file (its own placement is the import evidence)
        logger.warn(`Kindle EPUB fix failed: ${fixResult.error}. Continuing with original file.`);
        if (fixResult.verificationFailed) {
          kindleFixNote = 'Kindle fix could not be verified; original imported';
        }
      }
    } else {
      logger.info('Kindle EPUB fix disabled - organizing original file');
    }
  }

  // Read file rename configuration
  const fileRenameEnabledConfig = await prisma.configuration.findUnique({
    where: { key: 'file_rename_enabled' },
  });
  const fileRenameTemplateConfig = await prisma.configuration.findUnique({
    where: { key: 'file_rename_template' },
  });
  const ebookRenameConfig = {
    enabled: fileRenameEnabledConfig?.value === 'true',
    template: fileRenameTemplateConfig?.value || '{title}',
  };

  // What download cleanup would do decides both the compare cost and the request message
  const cleanupKind = await downloadCleanupKind(requestId, downloadPath, downloadHistoryId);

  // Organize ebook files (organizer will detect ebook type and skip audio-specific processing)
  // Pass all metadata that could be used in path templates (same as audiobooks)
  const result = await organizer.organizeEbook(
    effectiveDownloadPath,
    {
      title: book.title,
      author: book.author,
      narrator,
      asin: book.audibleAsin || undefined,
      year,
      series,
      seriesPart,
    },
    template,
    jobId ? { jobId, context: 'FileOrganizer.Ebook' } : undefined,
    isIndexerDownload,
    ebookRenameConfig,
    { compareExisting: deleteMayFollowFor(cleanupKind, cleanupSource) }
  );

  // Clean up fixed EPUB temp file after organization (regardless of success)
  if (fixedEpubPath) {
    await cleanupFixedEpub(fixedEpubPath);
    logger.info('Cleaned up temporary fixed EPUB');
  }

  if (!result.success) {
    throw new Error(`Ebook organization failed: ${result.errors.join(', ')}`);
  }

  logger.info(`Successfully moved ebook to ${result.targetPath}`);

  // #497: record the ebook file this import placed (only a 'copied' file is RMAB's); never throws
  await recordEbookPlacement(requestId, result.record, logger);

  // The organizer reads a temp copy when the Kindle fix ran; the original is epubFilePath
  const importedFile = fixedEpubPath ? epubFilePath : result.sourceFile;
  const ebookEvidence = await buildEbookEvidence(result, importedFile ?? undefined, downloadPath);
  const ebookMessage = [kindleFixNote, reportImportStatus(ebookEvidence, logger, { folderRemovalPlanned: cleanupKind === 'indexer' })]
    .filter(Boolean).join('; ') || null;

  // Update book record with file path
  await prisma.audiobook.update({
    where: { id: audiobookId },
    data: {
      filePath: result.targetPath,
      fileFormat: result.format || 'epub',
      status: 'completed',
      completedAt: new Date(),
      updatedAt: new Date(),
    },
  });

  // Update request to downloaded (terminal state for ebooks)
  await prisma.request.update({
    where: { id: requestId },
    data: {
      status: 'downloaded',
      progress: 100,
      errorMessage: ebookMessage,
      completedAt: new Date(),
      updatedAt: new Date(),
    },
  });

  // Apply post-import category to torrent client if configured
  await applyPostImportCategory(requestId, logger);

  logger.info(`Ebook request ${requestId} completed - status: downloaded (terminal)`);

  // Send "available" notification for ebooks at downloaded state
  // (since ebooks don't transition to 'available' via Plex matching)
  const jobQueue = getJobQueueService();
  await jobQueue.addNotificationJob(
    'request_available',
    requestId,
    book.title,
    book.author,
    request.user.plexUsername || 'Unknown User',
    undefined,
    'ebook'
  ).catch((error) => {
    logger.error('Failed to queue notification', { error: error instanceof Error ? error.message : String(error) });
  });

  // Trigger filesystem scan if enabled (the ebook library on Audiobookshelf, when set)
  await triggerScanAfterImport('ebook', logger);

  const configService = getConfigService();

  // Remove a direct HTTP download file now that it is in the library
  if (!isIndexerDownload) {
    await cleanupDirectDownloadSource({
      requestId,
      downloadPath,
      downloadHistoryId,
      targetPath: result.targetPath,
      evidence: ebookEvidence,
      configService,
      jobId,
      logger,
    });
  }

  // Cleanup downloads if configured (uses IDownloadClient.postProcess for client-specific cleanup)
  await cleanupDownloadAfterOrganize({
    requestId,
    downloadPath,
    downloadHistoryId,
    targetPath: result.targetPath,
    evidence: ebookEvidence,
    configService,
    jobId,
    logger,
  });

  // Cleanup source files if requested (manual import feature). Only the ebook
  // file that was imported is removed, never the folder around it: an import
  // folder can also hold an audiobook or other library content.
  if (cleanupSource) {
    await cleanupEbookSource(downloadPath, importedFile ?? undefined, result.targetPath, configService, jobId, logger, ebookEvidence);
  }

  return {
    success: true,
    message: 'Ebook organized successfully',
    requestId,
    audiobookId,
    targetPath: result.targetPath,
    format: result.format,
  };
}

/**
 * Create ebook request if ebook downloads are enabled
 * Called after audiobook organization completes. Skipped when the book folder
 * (targetPath) already holds an ebook file (#313), or when the book already has an
 * active ebook request (a parentless one is first linked to this request, #526).
 *
 * Supports two ebook sources:
 * - Anna's Archive (ebook_annas_archive_enabled) - Currently implemented
 * - Indexer Search (ebook_indexer_search_enabled) - Future feature, gracefully skipped
 */
async function createEbookRequestIfEnabled(
  parentRequestId: string,
  audiobook: { id: string; title: string; author: string; audibleAsin: string | null },
  userId: string,
  targetPath: string,
  logger: RMABLogger
): Promise<void> {
  try {
    // An ebook request that outlived an earlier audiobook request delete (#526) becomes this
    // request's child, whatever the ebook settings: the manual ebook routes find it by parent
    await relinkParentlessEbookRequest(parentRequestId, audiobook.id);

    const configService = getConfigService();

    // Check if auto-grab is enabled (default: true for backward compatibility)
    const autoGrabEnabled = await configService.get('ebook_auto_grab_enabled');
    if (autoGrabEnabled === 'false') {
      logger.info('Ebook auto-grab disabled, skipping automatic ebook request creation');
      return;
    }

    // Check which ebook sources are enabled
    const annasArchiveEnabled = await configService.get('ebook_annas_archive_enabled');
    const indexerSearchEnabled = await configService.get('ebook_indexer_search_enabled');

    // Legacy migration: check old key if new keys don't exist
    const legacyEnabled = await configService.get('ebook_sidecar_enabled');
    const isAnnasArchiveEnabled = annasArchiveEnabled === 'true' ||
      (annasArchiveEnabled === null && legacyEnabled === 'true');
    const isIndexerSearchEnabled = indexerSearchEnabled === 'true';

    // If no sources are enabled, skip ebook creation
    if (!isAnnasArchiveEnabled && !isIndexerSearchEnabled) {
      logger.info('Ebook downloads disabled (no sources enabled), skipping ebook request creation');
      return;
    }

    // At least one source is enabled - proceed with ebook request creation

    // Any active ebook request on this book counts, linked or not: one that outlived a
    // deleted audiobook request (#526) must not get a second one beside it
    const existingEbookRequest = await prisma.request.findFirst({
      where: {
        audiobookId: audiobook.id,
        type: 'ebook',
        deletedAt: null,
      },
    });

    if (existingEbookRequest) {
      logger.info(`Ebook request already exists for this book: ${existingEbookRequest.id}`);
      return;
    }

    // An ebook the user already put in the book folder: nothing to fetch (#313)
    const ebookOnDisk = await findEbookOnDisk(targetPath, audiobook.id, logger);
    if (ebookOnDisk) {
      logger.info(`Book folder already holds an ebook (${ebookOnDisk}), skipping automatic ebook request`);
      return;
    }

    logger.info(`Creating ebook request for "${audiobook.title}" (parent: ${parentRequestId})`);

    // Create new ebook request (auto-approved since parent was approved)
    const ebookRequest = await prisma.request.create({
      data: {
        userId,
        audiobookId: audiobook.id,
        type: 'ebook',
        parentRequestId,
        status: 'pending', // Will trigger search_ebook job
        progress: 0,
      },
    });

    logger.info(`Created ebook request ${ebookRequest.id}`);

    // Trigger ebook search job (Anna's Archive)
    const jobQueue = getJobQueueService();
    await jobQueue.addSearchEbookJob(ebookRequest.id, {
      id: audiobook.id,
      title: audiobook.title,
      author: audiobook.author,
      asin: audiobook.audibleAsin || undefined,
    });

    logger.info(`Triggered search_ebook job for request ${ebookRequest.id}`);
  } catch (error) {
    // Don't fail the main audiobook organization if ebook request creation fails
    logger.error(`Failed to create ebook request: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

// =========================================================================
// HELPER FUNCTIONS
// =========================================================================

/**
 * Detect the path to an EPUB file from download path
 * Handles both single file downloads (direct path) and directory downloads (indexer)
 *
 * @param downloadPath - Path to the download (file or directory)
 * @returns Full path to EPUB file, or null if no EPUB found
 */
async function detectEpubFilePath(downloadPath: string): Promise<string | null> {
  const fs = await import('fs/promises');
  const path = await import('path');

  try {
    const stats = await fs.stat(downloadPath);

    if (stats.isFile()) {
      // Single file - check if it's an EPUB
      if (path.extname(downloadPath).toLowerCase() === '.epub') {
        return downloadPath;
      }
      return null;
    }

    // Directory - search for EPUB file
    const files = await walkDirectory(downloadPath);
    const epubFile = files.find(file =>
      path.extname(file).toLowerCase() === '.epub'
    );

    if (epubFile) {
      return path.join(downloadPath, epubFile);
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Recursively walk directory to find all files
 * Returns relative paths from the base directory
 */
async function walkDirectory(dir: string, baseDir: string = ''): Promise<string[]> {
  const fs = await import('fs/promises');
  const path = await import('path');

  const files: string[] = [];

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = baseDir ? path.join(baseDir, entry.name) : entry.name;

      if (entry.isDirectory()) {
        const subFiles = await walkDirectory(fullPath, relativePath);
        files.push(...subFiles);
      } else {
        files.push(relativePath);
      }
    }
  } catch {
    // Directory not accessible
  }

  return files;
}

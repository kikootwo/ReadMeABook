/**
 * Component: Split Series Pack Job Processor
 * Documentation: documentation/features/series-pack-download.md
 *
 * Scans a completed series-pack download folder, matches discovered book groups
 * against the series's catalog books, persists per-book selectedFiles on each
 * child DownloadHistory row (for retry safety), and fans out organize_files jobs
 * with cleanupSource: false.
 */

import path from 'path';
import { Prisma } from '@/generated/prisma/client';
import { SplitSeriesPackPayload, getJobQueueService } from '../services/job-queue.service';
import { prisma } from '../db';
import { RMABLogger } from '../utils/logger';
import { scanSeriesPack } from '../utils/series-pack-scanner';
import { matchGroupsToSeriesBooks, type SeriesTargetBook } from '../utils/series-pack-matcher';

interface StoredSeriesBook {
  asin: string;
  title: string;
  author?: string;
  seriesPart?: string | null;
  durationMinutes?: number | null;
}

export interface SplitSummary {
  matched: Array<{
    requestId: string;
    asin: string;
    title: string;
    folderName: string;
    fileCount: number;
    confidence: number;
    reason: string;
  }>;
  skippedNotRequested: Array<{
    asin: string;
    title: string;
    folderName: string;
  }>;
  unmatchedFolders: Array<{
    folderName: string;
    relativePath: string;
    audioFileCount: number;
  }>;
  missingBooks: Array<{
    requestId: string;
    asin: string;
    title: string;
    fallbackAction: 'searching' | 'awaiting_search' | 'awaiting_import';
  }>;
  nestedArchivesFound: boolean;
  archiveFiles: string[];
  singleOmnibusFile: boolean;
}

function toRelativeSelectedFiles(downloadPath: string, folderPath: string, audioFiles: string[]): string[] {
  const normalizedRoot = downloadPath.replace(/\\/g, '/');
  return audioFiles.map((file) => {
    const full = path.join(folderPath, file);
    return path.relative(normalizedRoot, full).replace(/\\/g, '/');
  });
}

export async function processSplitSeriesPack(payload: SplitSeriesPackPayload): Promise<{
  success: boolean;
  seriesDownloadId: string;
  matchedCount: number;
  missingCount: number;
  unmatchedCount: number;
  status: string;
}> {
  const { seriesDownloadId, downloadPath, jobId } = payload;
  const logger = RMABLogger.forJob(jobId, 'SplitSeriesPack');

  const seriesDownload = await prisma.seriesDownload.findUnique({
    where: { id: seriesDownloadId },
    include: {
      requests: {
        where: { deletedAt: null, status: { in: ['downloading', 'processing', 'pending'] } },
        include: {
          audiobook: true,
          downloadHistory: {
            where: { selected: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      },
    },
  });

  if (!seriesDownload) {
    logger.warn(`SeriesDownload ${seriesDownloadId} not found`);
    return {
      success: false,
      seriesDownloadId,
      matchedCount: 0,
      missingCount: 0,
      unmatchedCount: 0,
      status: 'failed',
    };
  }

  if (seriesDownload.status === 'cancelled' || seriesDownload.requests.length === 0) {
    logger.info(`SeriesDownload ${seriesDownloadId} cancelled or has no active requests`);
    return {
      success: true,
      seriesDownloadId,
      matchedCount: 0,
      missingCount: 0,
      unmatchedCount: 0,
      status: 'cancelled',
    };
  }

  const activeRequests = seriesDownload.requests;
  logger.info(`Scanning series pack "${seriesDownload.seriesTitle}" at ${downloadPath} for ${activeRequests.length} book(s)`);

  const scan = await scanSeriesPack(downloadPath, {
    expectedBookCount: activeRequests.length,
  });

  // Build target book list: requested books + non-requested series books from snapshot
  // (so already-owned books in the pack are recognized and skipped instead of mis-matched).
  const requestedByAsin = new Map<string, typeof activeRequests[number]>();
  const targetBooks: SeriesTargetBook[] = [];

  for (const req of activeRequests) {
    const asin = req.audiobook.audibleAsin || req.audiobook.id;
    requestedByAsin.set(asin.toUpperCase(), req);
    targetBooks.push({
      requestId: req.id,
      audiobookId: req.audiobookId,
      downloadHistoryId: req.downloadHistory[0]?.id,
      asin,
      title: req.audiobook.title,
      author: req.audiobook.author,
      seriesPart: req.audiobook.seriesPart,
      requested: true,
    });
  }

  const storedAll = Array.isArray(seriesDownload.allSeriesBooks)
    ? (seriesDownload.allSeriesBooks as unknown as StoredSeriesBook[])
    : [];
  for (const sb of storedAll) {
    if (!sb?.asin || !sb?.title) continue;
    if (requestedByAsin.has(sb.asin.toUpperCase())) continue;
    targetBooks.push({
      asin: sb.asin,
      title: sb.title,
      author: sb.author,
      seriesPart: sb.seriesPart,
      durationMinutes: sb.durationMinutes,
      requested: false,
    });
  }

  // Handle nested archives or single-omnibus edge cases cleanly before matching
  if (scan.nestedArchivesFound) {
    const msg = `Series pack contains unextracted archives (${scan.archiveFiles.slice(0, 3).join(', ')}); extract and use Bulk Import`;
    logger.warn(msg);
    const summary: SplitSummary = {
      matched: [],
      skippedNotRequested: [],
      unmatchedFolders: [],
      missingBooks: activeRequests.map((r) => ({
        requestId: r.id,
        asin: r.audiobook.audibleAsin || '',
        title: r.audiobook.title,
        fallbackAction: 'awaiting_import',
      })),
      nestedArchivesFound: true,
      archiveFiles: scan.archiveFiles,
      singleOmnibusFile: false,
    };
    await prisma.seriesDownload.update({
      where: { id: seriesDownloadId },
      data: { status: 'failed', errorMessage: msg, splitSummary: summary as unknown as Prisma.InputJsonValue },
    });
    await prisma.request.updateMany({
      where: { id: { in: activeRequests.map((r) => r.id) }, deletedAt: null },
      data: { status: 'awaiting_import', errorMessage: msg, updatedAt: new Date() },
    });
    return {
      success: false,
      seriesDownloadId,
      matchedCount: 0,
      missingCount: activeRequests.length,
      unmatchedCount: 0,
      status: 'failed',
    };
  }

  if (scan.singleOmnibusFile) {
    const msg = `Series pack appears to be a single combined file instead of ${activeRequests.length} separate books; manual import required`;
    logger.warn(msg);
    const summary: SplitSummary = {
      matched: [],
      skippedNotRequested: [],
      unmatchedFolders: scan.groups.map((g) => ({
        folderName: g.folderName,
        relativePath: g.relativePath,
        audioFileCount: g.audioFileCount,
      })),
      missingBooks: activeRequests.map((r) => ({
        requestId: r.id,
        asin: r.audiobook.audibleAsin || '',
        title: r.audiobook.title,
        fallbackAction: 'awaiting_import',
      })),
      nestedArchivesFound: false,
      archiveFiles: scan.archiveFiles,
      singleOmnibusFile: true,
    };
    await prisma.seriesDownload.update({
      where: { id: seriesDownloadId },
      data: { status: 'failed', errorMessage: msg, splitSummary: summary as unknown as Prisma.InputJsonValue },
    });
    await prisma.request.updateMany({
      where: { id: { in: activeRequests.map((r) => r.id) }, deletedAt: null },
      data: { status: 'awaiting_import', errorMessage: msg, updatedAt: new Date() },
    });
    return {
      success: false,
      seriesDownloadId,
      matchedCount: 0,
      missingCount: activeRequests.length,
      unmatchedCount: scan.groups.length,
      status: 'failed',
    };
  }

  const matchResult = matchGroupsToSeriesBooks(scan.groups, targetBooks, {
    seriesTitle: seriesDownload.seriesTitle,
  });

  const jobQueue = getJobQueueService();
  const matchedSummary: SplitSummary['matched'] = [];

  // Fan out organize_files for each matched requested book
  for (const entry of matchResult.matched) {
    const { group, book, confidence, reason } = entry;
    if (!book.requestId || !book.audiobookId) continue;

    const selectedFiles = toRelativeSelectedFiles(downloadPath, group.folderPath, group.audioFiles);

    // Persist selectedFiles on DownloadHistory so retry_failed_imports never imports the whole pack
    if (book.downloadHistoryId) {
      await prisma.downloadHistory.update({
        where: { id: book.downloadHistoryId },
        data: { selectedFiles },
      });
    }

    await jobQueue.addOrganizeJob(
      book.requestId,
      book.audiobookId,
      downloadPath,
      undefined,
      false, // cleanupSource MUST stay false for pack slices
      selectedFiles,
      book.downloadHistoryId
    );

    matchedSummary.push({
      requestId: book.requestId,
      asin: book.asin,
      title: book.title,
      folderName: group.folderName,
      fileCount: selectedFiles.length,
      confidence,
      reason,
    });

    logger.info(`Matched "${group.folderName}" → "${book.title}" (${reason}, ${(confidence * 100).toFixed(0)}%, ${selectedFiles.length} file(s))`);
  }

  // Handle requested books not matched in the pack
  const missingSummary: SplitSummary['missingBooks'] = [];
  const hasUnmatchedFolders = matchResult.unmatchedGroups.length > 0;

  for (const missing of matchResult.missingRequestedBooks) {
    if (!missing.requestId || !missing.audiobookId) continue;

    if (hasUnmatchedFolders) {
      // Ambiguous folders exist in the pack — pause for manual match rather than double-downloading
      await prisma.request.updateMany({
        where: { id: missing.requestId, deletedAt: null },
        data: {
          status: 'awaiting_import',
          errorMessage: 'Series pack downloaded; manual match needed',
          updatedAt: new Date(),
        },
      });
      missingSummary.push({
        requestId: missing.requestId,
        asin: missing.asin,
        title: missing.title,
        fallbackAction: 'awaiting_import',
      });
    } else if (seriesDownload.fallbackToSingle) {
      await prisma.request.updateMany({
        where: { id: missing.requestId, deletedAt: null },
        data: {
          status: 'searching',
          progress: 0,
          errorMessage: null,
          updatedAt: new Date(),
        },
      });
      await jobQueue.addSearchJob(missing.requestId, {
        id: missing.audiobookId,
        title: missing.title,
        author: missing.author || seriesDownload.author,
        asin: missing.asin,
      });
      missingSummary.push({
        requestId: missing.requestId,
        asin: missing.asin,
        title: missing.title,
        fallbackAction: 'searching',
      });
      logger.info(`Book "${missing.title}" not in pack — queued individual search_indexers`);
    } else {
      await prisma.request.updateMany({
        where: { id: missing.requestId, deletedAt: null },
        data: {
          status: 'awaiting_search',
          progress: 0,
          errorMessage: 'Not found in series pack',
          updatedAt: new Date(),
        },
      });
      missingSummary.push({
        requestId: missing.requestId,
        asin: missing.asin,
        title: missing.title,
        fallbackAction: 'awaiting_search',
      });
    }
  }

  const finalStatus = matchedSummary.length === 0
    ? 'failed'
    : missingSummary.length === 0
      ? 'completed'
      : 'partial';

  const splitSummary: SplitSummary = {
    matched: matchedSummary,
    skippedNotRequested: matchResult.skippedNotRequested.map((s) => ({
      asin: s.book.asin,
      title: s.book.title,
      folderName: s.group.folderName,
    })),
    unmatchedFolders: matchResult.unmatchedGroups.map((g) => ({
      folderName: g.folderName,
      relativePath: g.relativePath,
      audioFileCount: g.audioFileCount,
    })),
    missingBooks: missingSummary,
    nestedArchivesFound: false,
    archiveFiles: scan.archiveFiles,
    singleOmnibusFile: false,
  };

  await prisma.seriesDownload.update({
    where: { id: seriesDownloadId },
    data: {
      status: finalStatus,
      splitSummary: splitSummary as unknown as Prisma.InputJsonValue,
      errorMessage: finalStatus === 'failed'
        ? 'Could not match any requested books in series pack'
        : null,
      completedAt: finalStatus === 'completed' ? new Date() : null,
    },
  });

  logger.info(
    `Split complete (${finalStatus}): ${matchedSummary.length} matched, ` +
    `${matchResult.skippedNotRequested.length} already-owned skipped, ` +
    `${missingSummary.length} missing, ${matchResult.unmatchedGroups.length} unmatched folders`
  );

  return {
    success: finalStatus !== 'failed',
    seriesDownloadId,
    matchedCount: matchedSummary.length,
    missingCount: missingSummary.length,
    unmatchedCount: matchResult.unmatchedGroups.length,
    status: finalStatus,
  };
}

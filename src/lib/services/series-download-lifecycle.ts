/**
 * Component: Series Download Lifecycle Helpers
 * Documentation: documentation/features/series-pack-download.md
 *
 * Shared Prisma lifecycle transitions for SeriesDownload coordinator rows:
 * - Permanent job failure safety net (marks active pack + active children failed)
 * - Cancelling an active pack when all child requests have been cancelled, denied, or deleted
 *
 * Zero Discord imports so services using this stay compliant with discord/zero-footprint tests.
 */

import { prisma } from '../db';

const FAILABLE_PACK_STATUSES = ['pending', 'downloading', 'splitting'];
const ACTIVE_PACK_STATUSES = ['pending', 'awaiting_approval', 'downloading', 'splitting'];
const FAILABLE_CHILD_STATUSES = ['pending', 'searching', 'downloading'];
const ACTIVE_CHILD_STATUSES = [
  'pending',
  'awaiting_approval',
  'searching',
  'downloading',
  'processing',
  'awaiting_import',
];

/**
 * Mark an active SeriesDownload and its still-in-flight child Requests failed.
 * Already-cancelled, completed, partial, or failed packs are left untouched.
 */
export async function markSeriesDownloadFailed(
  seriesDownloadId: string,
  errorMessage: string
): Promise<boolean> {
  const updated = await prisma.seriesDownload.updateMany({
    where: {
      id: seriesDownloadId,
      status: { in: FAILABLE_PACK_STATUSES },
    },
    data: {
      status: 'failed',
      errorMessage,
    },
  });

  if (updated.count === 0) return false;

  const activeChildren = await prisma.request.findMany({
    where: {
      seriesDownloadId,
      deletedAt: null,
      status: { in: FAILABLE_CHILD_STATUSES },
    },
    select: { id: true },
  });

  const childIds = activeChildren.map((r) => r.id);
  if (childIds.length > 0) {
    await prisma.request.updateMany({
      where: {
        id: { in: childIds },
        deletedAt: null,
        status: { in: FAILABLE_CHILD_STATUSES },
      },
      data: {
        status: 'failed',
        errorMessage: `Series pack failed: ${errorMessage}`,
        updatedAt: new Date(),
      },
    });

    await prisma.downloadHistory.updateMany({
      where: {
        requestId: { in: childIds },
        selected: true,
        downloadStatus: 'downloading',
      },
      data: {
        downloadStatus: 'failed',
        downloadError: errorMessage,
      },
    });
  }

  return true;
}

/**
 * Cancel an active SeriesDownload if it no longer has any non-deleted active child Requests.
 * Prevents orphaned awaiting_approval/pending packs from blocking future downloads with 409.
 */
export async function cancelSeriesDownloadIfNoActiveChildren(
  seriesDownloadId: string
): Promise<boolean> {
  const remaining = await prisma.request.count({
    where: {
      seriesDownloadId,
      deletedAt: null,
      status: { in: ACTIVE_CHILD_STATUSES },
    },
  });

  if (remaining > 0) return false;

  const updated = await prisma.seriesDownload.updateMany({
    where: {
      id: seriesDownloadId,
      status: { in: ACTIVE_PACK_STATUSES },
    },
    data: {
      status: 'cancelled',
    },
  });

  return updated.count > 0;
}

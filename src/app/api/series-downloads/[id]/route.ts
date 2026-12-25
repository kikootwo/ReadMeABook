/**
 * Component: Series Download Status API
 * Documentation: documentation/features/series-pack-download.md
 *
 * Returns status, progress, splitSummary, and child Request summaries for a
 * SeriesDownload coordinator record.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    if (!req.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await context.params;
    const seriesDownload = await prisma.seriesDownload.findUnique({
      where: { id },
      include: {
        requests: {
          where: { deletedAt: null },
          select: {
            id: true,
            status: true,
            progress: true,
            errorMessage: true,
            audiobook: {
              select: {
                id: true,
                audibleAsin: true,
                title: true,
                seriesPart: true,
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!seriesDownload) {
      return NextResponse.json({ error: 'NotFound', message: 'Series download not found' }, { status: 404 });
    }

    // Only the owner or an admin can inspect the series download
    if (req.user.role !== 'admin' && seriesDownload.userId !== req.user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    return NextResponse.json({
      id: seriesDownload.id,
      seriesAsin: seriesDownload.seriesAsin,
      seriesTitle: seriesDownload.seriesTitle,
      author: seriesDownload.author,
      status: seriesDownload.status,
      progress: seriesDownload.progress,
      downloadClient: seriesDownload.downloadClient,
      torrentHash: seriesDownload.torrentHash,
      nzbId: seriesDownload.nzbId,
      splitSummary: seriesDownload.splitSummary,
      errorMessage: seriesDownload.errorMessage,
      fallbackToSingle: seriesDownload.fallbackToSingle,
      createdAt: seriesDownload.createdAt,
      updatedAt: seriesDownload.updatedAt,
      completedAt: seriesDownload.completedAt,
      requests: seriesDownload.requests,
    });
  });
}

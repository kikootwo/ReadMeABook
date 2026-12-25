/**
 * Component: Series Pack Download API
 * Documentation: documentation/features/series-pack-download.md
 *
 * Creates a SeriesDownload coordinator record plus per-book Audiobook + Request
 * rows for selected missing books, enforces concurrent-pack & library/request
 * duplicate guards, validates the selected torrent via guardTorrentSelection(),
 * respects auto-approve settings, and queues download_series_pack.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { denyWithoutInteractiveSearchAccess } from '@/lib/middleware/interactive-search-access';
import { prisma } from '@/lib/db';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { guardTorrentSelection } from '@/lib/services/download-selection-guard';
import { markSeriesDownloadFailed } from '@/lib/services/series-download-lifecycle';
import { getImportBlocks } from '@/lib/utils/bulk-import-checks';
import { isLibraryCoverSource, sanitizeCoverArtUrl } from '@/lib/utils/cover-art-url';
import { jobWasQueued } from '@/lib/utils/job-queued-error';
import { resolveAutoApprove } from '@/lib/utils/permissions';
import { readJsonBody } from '@/lib/utils/request-body';
import { boundedArray, errorForLog, zodIssueDetails } from '@/lib/utils/zod-validation';
import { RMABLogger } from '@/lib/utils/logger';
import type { TorrentResult } from '@/lib/utils/ranking-algorithm';

const logger = RMABLogger.create('API.SeriesPackDownload');

const ACTIVE_PACK_STATUSES = ['pending', 'awaiting_approval', 'downloading', 'splitting'];

const SelectedBookSchema = z.object({
  asin: z.string().trim().min(1).max(32),
  title: z.string().trim().min(1).max(500),
  author: z.string().trim().min(1).max(300),
  narrator: z.string().trim().max(300).optional().nullable(),
  coverArtUrl: z.string().trim().max(2000).optional().nullable(),
  seriesPart: z.string().trim().max(64).optional().nullable(),
  durationMinutes: z.number().min(0).max(50000).optional().nullable(),
  releaseDate: z.string().trim().max(64).optional().nullable(),
});

const SeriesBookSnapshotSchema = z.object({
  asin: z.string().trim().min(1).max(32),
  title: z.string().trim().min(1).max(500),
  author: z.string().trim().max(300).optional().nullable(),
  seriesPart: z.string().trim().max(64).optional().nullable(),
  durationMinutes: z.number().min(0).max(50000).optional().nullable(),
});

const TorrentSchema = z.object({
  indexer: z.string().min(1).max(200),
  indexerId: z.number().int().optional(),
  title: z.string().min(1).max(1000),
  size: z.number().min(0),
  seeders: z.number().int().min(0).optional(),
  leechers: z.number().int().min(0).optional(),
  publishDate: z.union([z.string(), z.date()]).optional(),
  downloadUrl: z.string().min(1),
  infoUrl: z.string().optional(),
  infoHash: z.string().optional(),
  guid: z.string().optional().default(''),
  format: z.enum(['M4B', 'M4A', 'MP3', 'FLAC', 'OTHER']).optional(),
  bitrate: z.string().optional(),
  hasChapters: z.boolean().optional(),
  flags: boundedArray(z.string(), 20).optional(),
  protocol: z.string().optional(),
});

const DownloadPackSchema = z.object({
  seriesTitle: z.string().trim().min(1).max(300),
  author: z.string().trim().max(300).optional().default(''),
  selectedBooks: boundedArray(SelectedBookSchema, 100, { min: 1 }),
  allSeriesBooks: boundedArray(SeriesBookSnapshotSchema, 200).optional().default([]),
  torrent: TorrentSchema,
  fallbackToSingle: z.boolean().optional().default(true),
});

function parseOptionalDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function safeCoverUrl(raw: string | null | undefined): string | null {
  const sanitized = sanitizeCoverArtUrl(raw);
  if (!sanitized) return null;
  return isLibraryCoverSource(sanitized) ? sanitized : null;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ asin: string }> }
) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    try {
      if (!req.user) {
        return NextResponse.json(
          { error: 'Unauthorized', message: 'User not authenticated' },
          { status: 401 }
        );
      }

      const accessDenied = await denyWithoutInteractiveSearchAccess(req.user.id);
      if (accessDenied) return accessDenied;

      const { asin: rawSeriesAsin } = await context.params;
      if (!rawSeriesAsin || !/^[A-Z0-9]{10}$/i.test(rawSeriesAsin)) {
        return NextResponse.json(
          { error: 'ValidationError', message: 'Valid series ASIN is required' },
          { status: 400 }
        );
      }
      const seriesAsin = rawSeriesAsin.toUpperCase();

      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) return bodyResult.response;

      const parsed = DownloadPackSchema.safeParse(bodyResult.data);
      if (!parsed.success) {
        return NextResponse.json(
          {
            error: 'ValidationError',
            message: 'Invalid series pack download request',
            details: zodIssueDetails(parsed.error),
          },
          { status: 400 }
        );
      }

      const { seriesTitle, author, selectedBooks, allSeriesBooks, torrent, fallbackToSingle } = parsed.data;

      // Validate torrent/NZB URL against configured Prowlarr/Newznab base or magnet
      const guarded = await guardTorrentSelection(torrent as unknown as TorrentResult);
      if (!guarded.ok) {
        return NextResponse.json(
          { error: 'InvalidSelection', message: guarded.error },
          { status: 400 }
        );
      }

      // Deduplicate selectedBooks by ASIN (normalized uppercase) and filter out books already in library or actively requested
      const uniqueSelected = new Map<string, z.infer<typeof SelectedBookSchema>>();
      for (const b of selectedBooks) {
        const key = b.asin.toUpperCase();
        if (!uniqueSelected.has(key)) uniqueSelected.set(key, { ...b, asin: key });
      }

      const blocks = await getImportBlocks([...uniqueSelected.keys()]);
      const skippedBooks: Array<{ asin: string; title: string; reason: 'in_library' | 'already_requested' }> = [];
      const eligibleBooks: z.infer<typeof SelectedBookSchema>[] = [];

      for (const [asinUpper, book] of uniqueSelected) {
        const block = blocks.get(asinUpper);
        if (block?.inLibrary) {
          skippedBooks.push({ asin: book.asin, title: book.title, reason: 'in_library' });
        } else if (block?.hasActiveRequest) {
          skippedBooks.push({ asin: book.asin, title: book.title, reason: 'already_requested' });
        } else {
          eligibleBooks.push(book);
        }
      }

      if (eligibleBooks.length === 0) {
        return NextResponse.json(
          {
            error: 'NothingToRequest',
            message: 'All selected books are already in your library or actively requested.',
            skippedBooks,
          },
          { status: 409 }
        );
      }

      const user = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { role: true, autoApproveRequests: true, plexUsername: true },
      });
      if (!user) {
        return NextResponse.json({ error: 'Unauthorized', message: 'User not found' }, { status: 401 });
      }

      const autoApprove = await resolveAutoApprove(user.role, user.autoApproveRequests);
      const initialPackStatus = autoApprove ? 'pending' : 'awaiting_approval';
      const initialRequestStatus = autoApprove ? 'pending' : 'awaiting_approval';

      const normalizedTorrent: TorrentResult = {
        ...guarded.value,
        publishDate: guarded.value.publishDate ? new Date(guarded.value.publishDate) : new Date(),
      };

      // Guard against concurrent active packs and create SeriesDownload + Audiobook + Request rows atomically
      const txResult = await prisma.$transaction(async (tx) => {
        const existingActivePack = await tx.seriesDownload.findFirst({
          where: {
            seriesAsin,
            status: { in: ACTIVE_PACK_STATUSES },
          },
          select: { id: true, status: true },
        });
        if (existingActivePack) {
          return { conflictId: existingActivePack.id } as const;
        }

        const seriesDownload = await tx.seriesDownload.create({
          data: {
            userId: req.user!.id,
            seriesAsin,
            seriesTitle,
            author: author || eligibleBooks[0].author,
            status: initialPackStatus,
            selectedTorrent: normalizedTorrent as unknown as Prisma.InputJsonValue,
            allSeriesBooks: allSeriesBooks as unknown as Prisma.InputJsonValue,
            fallbackToSingle,
          },
        });

        const createdRequestIds: string[] = [];

        for (const book of eligibleBooks) {
          let audiobook = await tx.audiobook.findFirst({
            where: { audibleAsin: book.asin },
          });

          const releaseDate = parseOptionalDate(book.releaseDate);
          const cover = safeCoverUrl(book.coverArtUrl);

          if (!audiobook) {
            audiobook = await tx.audiobook.create({
              data: {
                audibleAsin: book.asin,
                title: book.title,
                author: book.author,
                narrator: book.narrator ?? null,
                coverArtUrl: cover,
                year: releaseDate ? releaseDate.getUTCFullYear() : null,
                series: seriesTitle,
                seriesPart: book.seriesPart ?? null,
                seriesAsin,
                status: 'requested',
              },
            });
          } else {
            // Backfill series fields if missing
            await tx.audiobook.update({
              where: { id: audiobook.id },
              data: {
                series: audiobook.series ?? seriesTitle,
                seriesPart: audiobook.seriesPart ?? book.seriesPart ?? null,
                seriesAsin: audiobook.seriesAsin ?? seriesAsin,
                ...(cover && !audiobook.coverArtUrl ? { coverArtUrl: cover } : {}),
              },
            });
          }

          const newReq = await tx.request.create({
            data: {
              userId: req.user!.id,
              audiobookId: audiobook.id,
              status: initialRequestStatus,
              type: 'audiobook',
              releaseDate,
              seriesDownloadId: seriesDownload.id,
            },
          });
          createdRequestIds.push(newReq.id);
        }

        return { seriesDownload, createdRequestIds } as const;
      });

      if ('conflictId' in txResult) {
        return NextResponse.json(
          {
            error: 'Conflict',
            message: 'A series pack download is already active for this series.',
            seriesDownloadId: txResult.conflictId,
          },
          { status: 409 }
        );
      }

      const created = txResult;
      const jobQueue = getJobQueueService();

      if (autoApprove) {
        try {
          await jobQueue.addDownloadSeriesPackJob(created.seriesDownload.id, normalizedTorrent);
        } catch (err) {
          if (!jobWasQueued(err)) {
            await markSeriesDownloadFailed(
              created.seriesDownload.id,
              'Failed to queue series pack download job'
            ).catch(() => {});
          }
          throw err;
        }
      } else if (created.createdRequestIds.length > 0) {
        await jobQueue.addNotificationJob(
          'request_pending_approval',
          created.createdRequestIds[0],
          `${seriesTitle} — Series Pack (${created.createdRequestIds.length} books)`,
          author || eligibleBooks[0].author,
          user.plexUsername || 'Unknown User',
          undefined,
          'audiobook'
        ).catch((err) => {
          logger.warn(`Failed to queue pending-approval notification: ${errorForLog(err)}`);
        });
      }

      logger.info(
        `Created SeriesDownload ${created.seriesDownload.id} for "${seriesTitle}" ` +
        `(${created.createdRequestIds.length} book(s), status=${initialPackStatus})`
      );

      return NextResponse.json(
        {
          seriesDownloadId: created.seriesDownload.id,
          status: initialPackStatus,
          createdRequestIds: created.createdRequestIds,
          skippedBooks,
          message: autoApprove
            ? `Series pack download started for ${created.createdRequestIds.length} book(s).`
            : `Series pack requested for ${created.createdRequestIds.length} book(s) — awaiting admin approval.`,
        },
        { status: 201 }
      );
    } catch (error) {
      logger.error(`Failed to start series pack download: ${errorForLog(error)}`);
      return NextResponse.json(
        { error: 'DownloadPackFailed', message: 'Failed to start series pack download' },
        { status: 500 }
      );
    }
  });
}

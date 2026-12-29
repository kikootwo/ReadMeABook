/**
 * Component: Requests API Routes
 * Documentation: documentation/backend/api.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { requestLanguageSchema } from '@/lib/utils/release-language-settings';
import { z } from 'zod';
import { errorForLog, zodIssueDetails } from '@/lib/utils/zod-validation';
import { RMABLogger } from '@/lib/utils/logger';
import { createRequestForUser } from '@/lib/services/request-creator.service';
import { COMPLETED_STATUSES } from '@/lib/constants/request-statuses';
import { readJsonBody } from '@/lib/utils/request-body';
import { hidePlacementRecord } from '@/lib/services/request-detail-query';
import { stripProwlarrKeyFromResults } from '@/lib/services/download-selection-guard';
import { withLibraryDisplayAll } from '@/lib/services/library/library-display';
import { isExplicitMarkOn } from '@/lib/services/audiobookshelf/explicit-flag';

const logger = RMABLogger.create('API.Requests');

const CreateRequestSchema = z.object({
  audiobook: z.object({
    asin: z.string(),
    title: z.string(),
    author: z.string(),
    narrator: z.string().optional(),
    description: z.string().optional(),
    coverArtUrl: z.string().optional(),
    durationMinutes: z.number().optional(),
    releaseDate: z.string().optional(),
    rating: z.number().nullable().optional(),
  }),
  /** Mark the request Explicit (#542): Audiobookshelf mode flags the book when it arrives; ignored while the setting is off */
  explicit: z.boolean().optional(),
  preferredLanguage: requestLanguageSchema.optional(),
});

/**
 * POST /api/requests
 * Create a new audiobook request
 */
export async function POST(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    try {
      if (!req.user) {
        return NextResponse.json(
          { error: 'Unauthorized', message: 'User not authenticated' },
          { status: 401 }
        );
      }

      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.data;
      const { audiobook, explicit, preferredLanguage } = CreateRequestSchema.parse(body);

      const skipAutoSearch = req.nextUrl.searchParams.get('skipAutoSearch') === 'true';

      const result = await createRequestForUser(req.user.id, {
        asin: audiobook.asin,
        title: audiobook.title,
        author: audiobook.author,
        narrator: audiobook.narrator,
        description: audiobook.description,
        coverArtUrl: audiobook.coverArtUrl,
      }, { skipAutoSearch, bypassIgnore: true, ...(preferredLanguage && { preferredLanguage }), explicit: explicit === true && (await isExplicitMarkOn()) });

      if (!result.success) {
        const statusMap: Record<string, { error: string; status: number }> = {
          already_available: { error: 'AlreadyAvailable', status: 409 },
          being_processed: { error: 'BeingProcessed', status: 409 },
          duplicate: { error: 'DuplicateRequest', status: 409 },
          user_not_found: { error: 'UserNotFound', status: 404 },
          ignored: { error: 'Ignored', status: 409 },
          access_unavailable: { error: 'AccessUnavailable', status: 409 },
        };
        const mapped = statusMap[result.reason] || { error: 'RequestError', status: 500 };
        return NextResponse.json(
          { error: mapped.error, message: result.message },
          { status: mapped.status }
        );
      }

      return NextResponse.json({
        success: true,
        request: hidePlacementRecord(result.request),
      }, { status: 201 });
    } catch (error) {
      logger.error('Failed to create request', { error: errorForLog(error) });

      if (error instanceof z.ZodError) {
        return NextResponse.json(
          {
            error: 'ValidationError',
            details: zodIssueDetails(error),
          },
          { status: 400 }
        );
      }

      return NextResponse.json(
        {
          error: 'RequestError',
          message: 'Failed to create audiobook request',
        },
        { status: 500 }
      );
    }
  });
}

// Status groups for server-side filtering and count aggregation
const STATUS_GROUPS: Record<string, string[]> = {
  active:    ['pending', 'searching', 'downloading', 'processing'],
  waiting:   ['awaiting_search', 'awaiting_import', 'awaiting_approval', 'awaiting_release'],
  completed: ['available', 'downloaded'],
  failed:    ['failed'],
  cancelled: ['cancelled', 'denied'],
};

/**
 * GET /api/requests
 * Get user's audiobook requests with cursor-based pagination and accurate counts.
 *
 * Query params:
 *   status   - filter group: 'active'|'waiting'|'completed'|'failed'|'cancelled'|specific status
 *   cursor   - request ID for cursor-based pagination (exclusive start)
 *   take     - page size (default 20, max 100)
 *   myOnly   - 'true' to restrict to current user even for admins
 *   type     - 'audiobook'|'ebook'
 *
 * Response: { requests, nextCursor, counts: { all, active, waiting, completed, failed, cancelled } }
 */
export async function GET(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    try {
      if (!req.user) {
        return NextResponse.json(
          { error: 'Unauthorized', message: 'User not authenticated' },
          { status: 401 }
        );
      }

      const searchParams = req.nextUrl.searchParams;
      const statusParam = searchParams.get('status');
      const cursor = searchParams.get('cursor');
      const take = Math.min(parseInt(searchParams.get('take') || '20', 10), 100);
      // Legacy support: honour `limit` if `take` not supplied
      const limit = searchParams.has('take')
        ? take
        : Math.min(parseInt(searchParams.get('limit') || '20', 10), 100);
      const myOnly = searchParams.get('myOnly') === 'true';
      const type = searchParams.get('type');
      const isAdmin = req.user.role === 'admin';

      // Base ownership filter
      const baseWhere: any = myOnly || !isAdmin ? { userId: req.user.id } : {};
      baseWhere.deletedAt = null;

      if (type && ['audiobook', 'ebook'].includes(type)) {
        baseWhere.type = type;
      }

      // Resolve status filter
      const statusFilter: any = {};
      if (statusParam) {
        const group = STATUS_GROUPS[statusParam];
        if (group) {
          statusFilter.status = { in: group };
        } else {
          // Treat as a specific status literal
          statusFilter.status = statusParam;
        }
      }

      const where = { ...baseWhere, ...statusFilter };

      // ── Paginated request fetch ──────────────────────────────────────────
      const requests = await prisma.request.findMany({
        where,
        include: {
          audiobook: { omit: { libraryAsin: false } }, // read by the library overlay (#325a)
          user: {
            select: { id: true, plexUsername: true },
          },
        },
        omit: { accessRequest: false }, // #624: sent only when true
        orderBy: { createdAt: 'desc' },
        take: limit + 1, // fetch one extra to determine if there's a next page
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      const hasNextPage = requests.length > limit;
      const page = hasNextPage ? requests.slice(0, limit) : requests;
      const nextCursor = hasNextPage ? page[page.length - 1].id : null;

      // A followed audiobook request shows the linked library item (#325a); one query per page
      const shown = (await withLibraryDisplayAll(page)).map(r => {
        const isCompleted = COMPLETED_STATUSES.includes(r.status as typeof COMPLETED_STATUSES[number]);
        const downloadAvailable = isCompleted && !!r.audiobook?.filePath;
        const audiobook = r.audiobook ? { ...r.audiobook, filePath: undefined } : r.audiobook;
        // Stored release picks are internal (they can carry source credentials); admins only
        const selectedTorrent = isAdmin ? r.selectedTorrent : undefined;
        // The ebook placement record (absolute library paths, #497) is for the request delete only;
        // the approval record (#232) and the Discord message references are server-side only
        return {
          ...r,
          selectedTorrent,
          audiobook,
          downloadAvailable,
          placedEbookFiles: undefined,
          approvalBypassedBy: undefined,
          discordCards: undefined,
          accessRequest: r.accessRequest ? true : undefined,
        };
      });
      // An admin's page carries stored picks: they go out without the indexer key
      const enriched = isAdmin ? await stripProwlarrKeyFromResults(shown) : shown;

      // ── Accurate counts per group (always scoped to ownership/type filter) ──
      const countWhere = { ...baseWhere };

      const [
        totalAll,
        totalActive,
        totalWaiting,
        totalCompleted,
        totalFailed,
        totalCancelled,
      ] = await Promise.all([
        prisma.request.count({ where: countWhere }),
        prisma.request.count({ where: { ...countWhere, status: { in: STATUS_GROUPS.active } } }),
        prisma.request.count({ where: { ...countWhere, status: { in: STATUS_GROUPS.waiting } } }),
        prisma.request.count({ where: { ...countWhere, status: { in: STATUS_GROUPS.completed } } }),
        prisma.request.count({ where: { ...countWhere, status: { in: STATUS_GROUPS.failed } } }),
        prisma.request.count({ where: { ...countWhere, status: { in: STATUS_GROUPS.cancelled } } }),
      ]);

      return NextResponse.json({
        success: true,
        requests: enriched,
        nextCursor,
        counts: {
          all:       totalAll,
          active:    totalActive,
          waiting:   totalWaiting,
          completed: totalCompleted,
          failed:    totalFailed,
          cancelled: totalCancelled,
        },
        // Legacy field for callers that still read `count`
        count: enriched.length,
      });
    } catch (error) {
      logger.error('Failed to get requests', { error: errorForLog(error) });
      return NextResponse.json(
        { error: 'FetchError', message: 'Failed to fetch requests' },
        { status: 500 }
      );
    }
  });
}

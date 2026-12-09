/**
 * Component: Manual Search API
 * Documentation: documentation/phase3/prowlarr.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { RMABLogger } from '@/lib/utils/logger';
import { hidePlacementRecord } from '@/lib/services/request-detail-query';
import { SEARCHABLE_STATUSES } from '@/lib/constants/request-statuses';
import { refuseAccessRequest } from '@/lib/services/access-request-guard';

const logger = RMABLogger.create('API.ManualSearch');

/**
 * POST /api/requests/[id]/manual-search
 * Manually trigger a search for torrents
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    try {
      if (!req.user) {
        return NextResponse.json(
          { error: 'Unauthorized', message: 'User not authenticated' },
          { status: 401 }
        );
      }

      const { id } = await params;

      // A deleted request answers 404 for everyone
      const requestRecord = await prisma.request.findFirst({
        where: { id, deletedAt: null },
        include: {
          audiobook: true,
        },
      });

      if (!requestRecord) {
        return NextResponse.json(
          { error: 'NotFound', message: 'Request not found' },
          { status: 404 }
        );
      }

      // Check authorization
      if (requestRecord.userId !== req.user.id && req.user.role !== 'admin') {
        return NextResponse.json(
          { error: 'Forbidden', message: 'You do not have access to this request' },
          { status: 403 }
        );
      }

      // An access request (#624) is never searched, downloaded or imported, in any status, for any role
      const accessRefusal = await refuseAccessRequest(id);
      if (accessRefusal) return accessRefusal;

      // Only allow manual search for pending, failed, awaiting_search, awaiting_release statuses
      if (!(SEARCHABLE_STATUSES as readonly string[]).includes(requestRecord.status)) {
        return NextResponse.json(
          {
            error: 'ValidationError',
            message: `Cannot manually search for request with status: ${requestRecord.status}`,
          },
          { status: 400 }
        );
      }

      // Trigger appropriate search job based on request type
      const jobQueue = getJobQueueService();
      const audiobookData = {
        id: requestRecord.audiobook.id,
        title: requestRecord.audiobook.title,
        author: requestRecord.audiobook.author,
        asin: requestRecord.audiobook.audibleAsin || undefined,
      };

      if (requestRecord.type === 'ebook') {
        await jobQueue.addSearchEbookJob(id, audiobookData);
      } else {
        await jobQueue.addSearchJob(id, audiobookData);
      }

      // Update request status
      const updated = await prisma.request.update({
        where: { id },
        data: {
          status: 'pending',
          progress: 0,
          errorMessage: null,
          autoRerequestCount: 0, // a user retry restarts the automatic re-request backoff
          updatedAt: new Date(),
        },
        include: {
          audiobook: true,
        },
      });

      return NextResponse.json({
        success: true,
        request: hidePlacementRecord(updated),
        message: 'Manual search initiated',
      });
    } catch (error) {
      logger.error('Failed to trigger manual search', { error: error instanceof Error ? error.message : String(error) });
      return NextResponse.json(
        {
          error: 'SearchError',
          message: 'Failed to initiate manual search',
        },
        { status: 500 }
      );
    }
  });
}

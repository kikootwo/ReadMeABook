/**
 * Component: Individual Request API Routes
 * Documentation: documentation/backend/services/api-tokens.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { RMABLogger } from '@/lib/utils/logger';
import { CLIENT_PROTOCOL_MAP, DownloadClientType } from '@/lib/interfaces/download-client.interface';
import { cancelLoadedRequest } from '@/lib/services/request-cancel.service';
import { cancelResponse } from '@/lib/utils/cancel-response';
import { ADMIN_REQUEST_DETAIL_INCLUDE, OWNER_REQUEST_DETAIL_SELECT, hidePlacementRecord, hideStoredPick, withRequestLibraryDisplay } from '@/lib/services/request-detail-query';
import { stripProwlarrKeyFromResults } from '@/lib/services/download-selection-guard';
import { readJsonBody } from '@/lib/utils/request-body';
import { toJsonSafe } from '@/lib/utils/json-safe';
import { refuseAccessRequest } from '@/lib/services/access-request-guard';

const logger = RMABLogger.create('API.RequestById');

/**
 * GET /api/requests/[id]
 * Get a specific request by ID
 */
export async function GET(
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

      const isAdmin = req.user.role === 'admin';
      const where = { id, deletedAt: null }; // Only show active requests

      // Every caller gets the job summary; non-admins (owners, API tokens) get an explicit field list
      const requestRecord = isAdmin
        ? await prisma.request.findFirst({ where, include: ADMIN_REQUEST_DETAIL_INCLUDE })
        : await prisma.request.findFirst({ where, select: OWNER_REQUEST_DETAIL_SELECT });

      if (!requestRecord) {
        return NextResponse.json(
          { error: 'NotFound', message: 'Request not found' },
          { status: 404 }
        );
      }

      // Check authorization: users can only see their own requests, admins can see all
      if (requestRecord.userId !== req.user.id && req.user.role !== 'admin') {
        return NextResponse.json(
          { error: 'Forbidden', message: 'You do not have access to this request' },
          { status: 403 }
        );
      }

      // A followed request shows the library's edition (#325a); applied after the ownership check
      const shown = await withRequestLibraryDisplay(requestRecord);

      // Sizes are BigInt columns, which JSON.stringify cannot serialize (#261). Stored links lose the indexer key for every role.
      return NextResponse.json({
        success: true,
        request: toJsonSafe(await stripProwlarrKeyFromResults(isAdmin ? hidePlacementRecord(shown) : shown)),
      });
    } catch (error) {
      logger.error('Failed to get request', { error: error instanceof Error ? error.message : String(error) });
      return NextResponse.json(
        {
          error: 'FetchError',
          message: 'Failed to fetch request',
        },
        { status: 500 }
      );
    }
  });
}

/**
 * PATCH /api/requests/[id]
 * Update a request (cancel, retry, etc.)
 */
export async function PATCH(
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
      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.data;
      const { action } = body;

      const requestRecord = await prisma.request.findFirst({
        where: {
          id,
          deletedAt: null, // Only allow updates to active requests
        },
        include: {
          audiobook: true,
          user: { select: { plexUsername: true } },
        },
      });

      if (!requestRecord) {
        return NextResponse.json(
          { error: 'NotFound', message: 'Request not found or already deleted' },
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

      if (action === 'cancel') {
        return cancelResponse(await cancelLoadedRequest(requestRecord, { audience: req.user.role === 'admin' ? 'admin' : 'owner' }));
      } else if (action === 'retry') {
        // An access request (#624) is never searched, downloaded or imported, in any status, for any role
        const accessRefusal = await refuseAccessRequest(id);
        if (accessRefusal) return accessRefusal;
        // Retry failed request - allow users to retry their own warn/failed requests
        // Only allow retry for failed, warn, or awaiting_* statuses
        const retryableStatuses = ['failed', 'warn', 'awaiting_search', 'awaiting_import', 'awaiting_release'];

        if (!retryableStatuses.includes(requestRecord.status)) {
          return NextResponse.json(
            {
              error: 'ValidationError',
              message: `Cannot retry request with status: ${requestRecord.status}`,
            },
            { status: 400 }
          );
        }

        // Determine which job to trigger based on the current status
        const { getJobQueueService } = await import('@/lib/services/job-queue.service');
        const jobQueue = getJobQueueService();

        let jobType: string;
        let updated;

        if (requestRecord.status === 'warn' || requestRecord.status === 'awaiting_import') {
          // Retry import, unless one is already queued or running (#629); a failed check queues nothing
          let queued: boolean;
          try {
            queued = await jobQueue.hasQueuedImport(id);
          } catch (checkError) {
            logger.error('Could not check for a queued import', { requestId: id, error: checkError instanceof Error ? checkError.message : String(checkError) });
            return NextResponse.json({ error: 'ImportCheckFailed', message: 'Could not check whether an import for this request is already queued; try again' }, { status: 503 });
          }
          if (queued) {
            return NextResponse.json({ error: 'ImportQueued', message: 'An import for this request is already queued or running' }, { status: 409 });
          }

          const requestWithData = await prisma.request.findFirst({
            where: {
              id,
              deletedAt: null,
            },
            include: {
              audiobook: true,
              downloadHistory: {
                where: { selected: true },
                orderBy: { createdAt: 'desc' },
                take: 1,
              },
            },
          });

          if (!requestWithData || !requestWithData.downloadHistory[0]) {
            return NextResponse.json(
              {
                error: 'ValidationError',
                message: 'No download history found, cannot retry import',
              },
              { status: 400 }
            );
          }

          const downloadHistory = requestWithData.downloadHistory[0];

          // Get download path from the appropriate download client
          let downloadPath: string;

          // Get download path via unified interface
          const clientId = downloadHistory.downloadClientId || downloadHistory.torrentHash || downloadHistory.nzbId;
          const clientType = downloadHistory.downloadClient || 'qbittorrent';

          if (!clientId || clientType === 'direct') {
            return NextResponse.json(
              {
                error: 'ValidationError',
                message: 'No download client ID found in history',
              },
              { status: 400 }
            );
          }

          const { getConfigService } = await import('@/lib/services/config.service');
          const { getDownloadClientManager } = await import('@/lib/services/download-client-manager.service');
          const configService = getConfigService();
          const manager = getDownloadClientManager(configService);
          const protocol = CLIENT_PROTOCOL_MAP[clientType as DownloadClientType] || 'torrent';
          const client = await manager.getClientServiceForProtocol(protocol as 'torrent' | 'usenet');

          if (!client) {
            return NextResponse.json(
              {
                error: 'ValidationError',
                message: `No ${clientType} client configured`,
              },
              { status: 400 }
            );
          }

          const info = await client.getDownload(clientId);
          if (!info?.downloadPath) {
            return NextResponse.json(
              {
                error: 'ValidationError',
                message: `Download path not available from ${client.clientType}`,
              },
              { status: 400 }
            );
          }
          downloadPath = info.downloadPath;

          await jobQueue.addOrganizeJob(
            id,
            requestWithData.audiobook.id,
            downloadPath,
            undefined,
            undefined,
            undefined,
            downloadHistory.id
          );

          updated = await prisma.request.update({
            where: { id },
            data: {
              status: 'processing',
              progress: 100,
              errorMessage: null, autoRerequestCount: 0,
              updatedAt: new Date(),
            },
            include: {
              audiobook: true,
            },
          });

          jobType = 'import';
        } else {
          // Retry search
          const requestWithData = await prisma.request.findFirst({
            where: {
              id,
              deletedAt: null,
            },
            include: {
              audiobook: true,
            },
          });

          if (!requestWithData) {
            return NextResponse.json(
              { error: 'NotFound', message: 'Request not found' },
              { status: 404 }
            );
          }

          await jobQueue.addSearchJob(id, {
            id: requestWithData.audiobook.id,
            title: requestWithData.audiobook.title,
            author: requestWithData.audiobook.author,
            asin: requestWithData.audiobook.audibleAsin || undefined,
          });

          updated = await prisma.request.update({
            where: { id },
            data: {
              status: 'pending',
              progress: 0,
              errorMessage: null, autoRerequestCount: 0,
              updatedAt: new Date(),
            },
            include: {
              audiobook: true,
            },
          });

          jobType = 'search';
        }

        return NextResponse.json({
          success: true,
          // As the GET: the stored pick for admins only, and without the indexer key
          request: await stripProwlarrKeyFromResults(hideStoredPick(updated, req.user.role)),
          message: `Request retry initiated (${jobType})`,
        });
      }

      return NextResponse.json(
        {
          error: 'ValidationError',
          message: 'Invalid action',
        },
        { status: 400 }
      );
    } catch (error) {
      logger.error('Failed to update request', { error: error instanceof Error ? error.message : String(error) });
      return NextResponse.json(
        {
          error: 'UpdateError',
          message: 'Failed to update request',
        },
        { status: 500 }
      );
    }
  });
}

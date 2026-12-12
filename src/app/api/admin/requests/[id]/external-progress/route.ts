/**
 * Component: Admin Request External Progress API
 * Documentation: documentation/backend/services/api-tokens.md
 *
 * Another app that fills a request itself (and so never lets RMAB search) reports what it is doing, so the
 * requester can follow it on their request card. Only a note: the request's status, jobs, downloads and
 * updatedAt are never changed, and RMAB's own library scan still marks it available.
 */

import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@/generated/prisma';
import { z } from 'zod';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { RMABLogger } from '@/lib/utils/logger';
import { readJsonBody } from '@/lib/utils/request-body';
import { errorForLog, zodIssueDetails } from '@/lib/utils/zod-validation';
import {
  EXTERNAL_PROGRESS_MESSAGE_MAX,
  EXTERNAL_PROGRESS_SOURCE_MAX,
  EXTERNAL_PROGRESS_STATES,
  type ExternalProgress,
} from '@/lib/constants/external-progress';

const logger = RMABLogger.create('API.Admin.ExternalProgress');

const ExternalProgressSchema = z.object({
  source: z.string().trim().min(1).max(EXTERNAL_PROGRESS_SOURCE_MAX),
  // null clears what was reported
  state: z.enum(EXTERNAL_PROGRESS_STATES).nullable(),
  message: z.string().trim().max(EXTERNAL_PROGRESS_MESSAGE_MAX).nullish(),
}).strict();

/**
 * PUT /api/admin/requests/[id]/external-progress
 * Body: { source: string, state: queued | searching | downloading | importing | imported | failed | null, message?: string }
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const { id } = await params;
      try {
        const bodyResult = await readJsonBody(req);
        if (!bodyResult.ok) return bodyResult.response;
        const parsed = ExternalProgressSchema.safeParse(bodyResult.data);
        if (!parsed.success) {
          logger.warn('Invalid external progress body', { requestId: id, error: errorForLog(parsed.error) });
          return NextResponse.json(
            { error: 'ValidationError', details: zodIssueDetails(parsed.error) },
            { status: 400 }
          );
        }

        const existing = await prisma.request.findFirst({
          where: { id, deletedAt: null },
          select: { id: true, updatedAt: true },
        });
        if (!existing) {
          return NextResponse.json({ error: 'NotFound', message: 'Request not found' }, { status: 404 });
        }

        const { source, state, message } = parsed.data;
        const progress: ExternalProgress | null = state
          ? { source, state, message: message || null, updatedAt: new Date().toISOString() }
          : null;

        // updatedAt is written back as it was: it says when RMAB last changed the request, and RMAB's own
        // checks read it. A note from another app is not that.
        await prisma.request.update({
          where: { id },
          data: {
            externalProgress: progress ? (progress as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
            updatedAt: existing.updatedAt,
          },
        });

        logger.info(`External progress ${progress ? `set to ${state}` : 'cleared'} for request ${id}`, {
          requestId: id,
          source,
          state,
          adminId: req.user?.id,
          viaToken: Boolean(req.apiToken),
        });

        return NextResponse.json({ success: true, externalProgress: progress });
      } catch (error) {
        logger.error('Failed to save external progress', { requestId: id, error: errorForLog(error) });
        return NextResponse.json(
          { error: 'ServerError', message: 'Failed to save external progress' },
          { status: 500 }
        );
      }
    });
  });
}

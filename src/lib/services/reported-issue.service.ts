/**
 * Component: Reported Issue Service
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * Handles user-reported problems with available audiobooks (a card owned through another edition
 * reports against the library item it links to).
 * Supports dismiss (admin closes) and replace (admin picks new torrent) workflows.
 */

import { prisma } from '@/lib/db';
import { findPlexMatch } from '@/lib/utils/audiobook-matcher';
import { RMABLogger } from '@/lib/utils/logger';
import { UNAPPROVED_STATUSES } from '@/lib/constants/request-statuses';
import { coverForRequestedBook, detailsForNewBook, lookUpBookDetails, type BookDetailsSource } from '@/lib/services/request-book-details';

const logger = RMABLogger.create('ReportedIssue');

/** The way out when a replace keeps the current files (the guard keeps refusing until they are gone). */
const REPLACE_EXIT = 'Remove those files manually, then re-request the book after the next library scan.';

type ReportMetadata = { title?: string; author?: string; coverArtUrl?: string; plexGuid?: string };

/**
 * The book an issue is recorded against: the card's own ASIN when it is in the library. Otherwise a
 * card owned through another edition (#639) links the library item by `plexGuid`: that item's ASIN,
 * with its own title/author as the fallback details (never the card's). Else a 404.
 */
async function bookToReport(asin: string, metadata?: ReportMetadata): Promise<{ asin: string; fallback: Omit<ReportMetadata, 'plexGuid'> }> {
  const { plexGuid, ...sent } = metadata ?? {};
  const plexMatch = await findPlexMatch({ asin, title: sent.title || '', author: sent.author || '' });
  if (plexMatch) return { asin, fallback: sent };

  const item = plexGuid ? await prisma.plexLibrary.findUnique({ where: { plexGuid }, select: { asin: true, title: true, author: true } }) : null;
  const itemAsin = item?.asin?.trim();
  if (!item || !itemAsin) throw new ReportedIssueError('This audiobook is not currently in your library', 404);
  logger.info(`Card ${asin} is owned through library item ${plexGuid}: reporting against its ASIN ${itemAsin}`);
  return { asin: itemAsin, fallback: { title: item.title, author: item.author } };
}

/** Report an issue with an available audiobook */
export async function reportIssue(cardAsin: string, reporterId: string, reason: string, metadata?: ReportMetadata) {
  // Validate the book is in the library (or the library item the card links to)
  const { asin, fallback } = await bookToReport(cardAsin, metadata);

  // Find or create audiobook record for this ASIN
  let audiobook = await prisma.audiobook.findFirst({
    where: { audibleAsin: asin },
  });

  if (!audiobook) {
    // Title, author and cover from the Audible lookup; the sent ones only when it has none (a sent cover only if an Audible image)
    let lookedUp: BookDetailsSource | null = null;
    try {
      lookedUp = await lookUpBookDetails(asin, { fillSeries: false });
    } catch (error) {
      logger.warn(`Audible lookup failed for ASIN ${asin}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const details = detailsForNewBook(lookedUp, {
      title: fallback.title || 'Unknown Title',
      author: fallback.author || 'Unknown Author',
    });
    audiobook = await prisma.audiobook.create({
      data: {
        audibleAsin: asin,
        title: details.title,
        author: details.author,
        coverArtUrl: coverForRequestedBook(lookedUp, fallback.coverArtUrl),
        status: 'requested',
      },
    });
    logger.info(`Created audiobook record for ASIN ${asin} to link reported issue`);
  }

  // Check for existing open issue
  const existingIssue = await prisma.reportedIssue.findFirst({
    where: {
      audiobookId: audiobook.id,
      status: 'open',
    },
  });

  if (existingIssue) {
    throw new ReportedIssueError('An issue has already been reported for this audiobook', 409);
  }

  const issue = await prisma.reportedIssue.create({
    data: {
      audiobookId: audiobook.id,
      reporterId,
      reason,
    },
    include: {
      audiobook: { select: { title: true, author: true, audibleAsin: true } },
      reporter: { select: { plexUsername: true } },
    },
  });

  logger.info(`Issue reported for "${audiobook.title}" by user ${reporterId}`);

  // Queue notification (non-blocking)
  try {
    const { getJobQueueService } = await import('./job-queue.service');
    const jobQueue = getJobQueueService();
    await jobQueue.addNotificationJob(
      'issue_reported',
      issue.id,
      audiobook.title,
      audiobook.author,
      issue.reporter.plexUsername,
      reason
    );
  } catch (error) {
    logger.error('Failed to queue issue_reported notification', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return issue;
}

/**
 * Dismiss a reported issue (admin action)
 */
export async function dismissIssue(issueId: string, adminUserId: string) {
  const issue = await prisma.reportedIssue.findUnique({
    where: { id: issueId },
  });

  if (!issue) {
    throw new ReportedIssueError('Issue not found', 404);
  }

  if (issue.status !== 'open') {
    throw new ReportedIssueError('Issue is already resolved', 409);
  }

  const updated = await prisma.reportedIssue.update({
    where: { id: issueId },
    data: {
      status: 'dismissed',
      resolvedAt: new Date(),
      resolvedById: adminUserId,
    },
  });

  logger.info(`Issue ${issueId} dismissed by admin ${adminUserId}`);
  return updated;
}

/**
 * Replace audiobook content for a reported issue (atomic admin action):
 * 1. Validate issue is open
 * 2. Delete old content (via request delete or direct library deletion)
 * 3. Create new request + start download with selected torrent
 * 4. Resolve issue as "replaced"
 */
export async function replaceAudiobook(
  issueId: string,
  adminUserId: string,
  torrent: any
) {
  const issue = await prisma.reportedIssue.findUnique({
    where: { id: issueId },
    include: {
      audiobook: {
        select: {
          id: true,
          title: true,
          author: true,
          audibleAsin: true,
          coverArtUrl: true,
          narrator: true,
          plexGuid: true,
          absItemId: true,
          filePath: true,
          filesHash: true,
        },
      },
    },
  });

  if (!issue) {
    throw new ReportedIssueError('Issue not found', 404);
  }

  if (issue.status !== 'open') {
    throw new ReportedIssueError('Issue is already resolved', 409);
  }

  const audiobook = issue.audiobook;

  // Step 1: Find existing active request for this audiobook
  const existingRequest = await prisma.request.findFirst({
    where: {
      audiobookId: audiobook.id,
      type: 'audiobook',
      deletedAt: null,
    },
    orderBy: { createdAt: 'desc' },
    include: { user: { select: { id: true, deletedAt: true, registrationStatus: true } } },
  });
  const requester = replacementRequester(existingRequest, adminUserId);

  // Step 2: Delete old content
  let ebookStays = false;
  if (existingRequest) {
    // The old files must go before new ones are fetched: when the library delete
    // guard would keep them, stop before touching anything
    const { audiobookFolderKeptReason } = await import('./request-delete-files');
    const keptReason = await audiobookFolderKeptReason(audiobook);
    if (keptReason) {
      logger.warn(`Replace for "${audiobook.title}" stopped: files kept: ${keptReason}`);
      throw new ReportedIssueError(`Replace stopped: the current files were kept (${keptReason}). Nothing was changed. ${REPLACE_EXIT}`, 409);
    }

    // Has an RMAB request — use deleteRequest which handles torrent cleanup, files, library backend
    const { deleteRequest } = await import('./request-delete.service');
    const deleteResult = await deleteRequest(existingRequest.id, adminUserId);
    if (deleteResult.filesKeptReason) {
      // Changed since the check above (or the removal failed): no reset, no new request
      logger.warn(`Replace for "${audiobook.title}" stopped after delete: files kept: ${deleteResult.filesKeptReason}`);
      throw new ReportedIssueError(`Replace stopped: the old request was deleted but its files were kept (${deleteResult.filesKeptReason}). The book was not reset and no download started. ${REPLACE_EXIT}`, 409);
    }
    if (!deleteResult.success) {
      logger.warn(`deleteRequest partial failure for ${existingRequest.id}: ${deleteResult.error}`);
      // Continue anyway - we want replacement to proceed
    }
    logger.info(`Deleted existing request ${existingRequest.id} for replacement`);
    // A delivered ebook request outlives the delete (#526): the book keeps the stored
    // path deleteRequest pointed at its ebook's folder, so the ebook stays downloadable
    if (deleteResult.success) {
      const { hasDeliveredEbookRequest } = await import('./request-delete-children');
      ebookStays = await hasDeliveredEbookRequest(audiobook.id);
    }
  } else {
    // No active request. A stored folder (e.g. an earlier delete kept the files) goes
    // through the library delete guard; only a book added outside RMAB is removed via
    // the backend alone
    const { removeLibraryContentForReplace } = await import('./replace-library-content');
    const keptReason = await removeLibraryContentForReplace(audiobook);
    if (keptReason) {
      logger.warn(`Replace for "${audiobook.title}" stopped: files kept: ${keptReason}`);
      throw new ReportedIssueError(`Replace stopped: the current files were kept (${keptReason}). Nothing was changed. ${REPLACE_EXIT}`, 409);
    }
    logger.info(`Deleted library content for "${audiobook.title}" (no active request)`);
  }

  // Step 3: Reset audiobook record for new request (the stored path stays when a delivered ebook request remains)
  await prisma.audiobook.update({
    where: { id: audiobook.id },
    data: {
      status: 'requested',
      plexGuid: null,
      absItemId: null,
      ...(ebookStays ? {} : { filePath: null, fileFormat: null }),
      fileSizeBytes: null,
      filesHash: null,
    },
  });

  // Step 4: Create new request + start download (admin-initiated, no approval needed)
  const newRequest = await prisma.request.create({
    data: {
      userId: requester.userId,
      approvalBypassedBy: requester.approvalBypassedBy,
      // The mark belongs to the book's content, not the person (#542): kept whoever becomes the requester
      explicit: existingRequest?.explicit === true,
      audiobookId: audiobook.id,
      status: 'downloading',
      type: 'audiobook',
      progress: 0,
    },
    include: {
      audiobook: true,
      user: { select: { id: true, plexUsername: true } },
    },
  });

  // Queue download job with selected torrent
  const { getJobQueueService } = await import('./job-queue.service');
  const jobQueue = getJobQueueService();
  await jobQueue.addDownloadJob(
    newRequest.id,
    {
      id: audiobook.id,
      title: audiobook.title,
      author: audiobook.author,
    },
    torrent
  );

  // Step 5: Resolve issue
  await prisma.reportedIssue.update({
    where: { id: issueId },
    data: {
      status: 'replaced',
      resolvedAt: new Date(),
      resolvedById: adminUserId,
    },
  });

  logger.info(`Issue ${issueId} resolved via replacement. New request: ${newRequest.id} (requester ${requester.userId === adminUserId ? 'the admin' : requester.userId})`);
  return { issue, request: newRequest };
}

type ReplacedRequest = {
  status: string;
  approvalBypassedBy: string | null;
  user: { id: string; deletedAt: Date | null; registrationStatus: string | null };
};

/**
 * Who the replacement request belongs to (#571): the requester of the request it replaces,
 * with that request's approval record (an approved request stays tagged for them, one
 * delivered without approval stays untagged). The admin instead when there was no request
 * (book added outside RMAB), the requester could not request now (deleted, or registration
 * pending or rejected), or the request's status is awaiting approval, denied or cancelled.
 * A delivered request keeps its requester whatever its approval record says.
 */
function replacementRequester(existing: ReplacedRequest | null, adminUserId: string) {
  const user = existing?.user;
  const canRequest = !!user && !user.deletedAt && (user.registrationStatus === null || user.registrationStatus === 'approved');
  if (!existing || !canRequest || (UNAPPROVED_STATUSES as readonly string[]).includes(existing.status)) {
    return { userId: adminUserId, approvalBypassedBy: null };
  }
  return { userId: existing.user.id, approvalBypassedBy: existing.approvalBypassedBy };
}

/**
 * Get all open issues with audiobook metadata and reporter info (admin list)
 */
export async function getOpenIssues() {
  return prisma.reportedIssue.findMany({
    where: { status: 'open' },
    include: {
      audiobook: {
        select: {
          id: true,
          title: true,
          author: true,
          coverArtUrl: true,
          audibleAsin: true,
        },
      },
      reporter: {
        select: {
          id: true,
          plexUsername: true,
          avatarUrl: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Batch query for open issues by ASINs (used for enrichment in audiobook-matcher)
 */
export async function getOpenIssuesByAsins(asins: string[]): Promise<Set<string>> {
  if (asins.length === 0) return new Set();

  const issues = await prisma.reportedIssue.findMany({
    where: {
      status: 'open',
      audiobook: {
        audibleAsin: { in: asins },
      },
    },
    select: {
      audiobook: {
        select: { audibleAsin: true },
      },
    },
  });

  return new Set(
    issues
      .map((i) => i.audiobook.audibleAsin)
      .filter((asin): asin is string => asin !== null)
  );
}

/**
 * Custom error class for reported issues
 */
export class ReportedIssueError extends Error {
  constructor(
    message: string,
    public statusCode: number
  ) {
    super(message);
    this.name = 'ReportedIssueError';
  }
}

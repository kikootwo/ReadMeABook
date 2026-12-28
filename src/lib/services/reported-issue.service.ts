/**
 * Component: Reported Issue Service
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * Handles user-reported problems with available audiobooks (a card owned through another edition
 * reports against the library item it links to).
 * Supports dismiss (admin closes) and replace (admin picks new torrent) workflows.
 */

import { prisma } from '@/lib/db';
import { RMABLogger } from '@/lib/utils/logger';
import { UNAPPROVED_STATUSES } from '@/lib/constants/request-statuses';
import { audiobookToReport, type ReportMetadata } from '@/lib/services/reported-issue-book';
import { ReportedIssueError } from '@/lib/services/reported-issue-error';

const logger = RMABLogger.create('ReportedIssue');

/** The way out when a replace keeps the current files (the guard keeps refusing until they are gone). */
const REPLACE_EXIT = 'Remove those files manually, then re-request the book after the next library scan.';

/** Report an issue with an available audiobook (the row it lands on: reported-issue-book.ts) */
export async function reportIssue(cardAsin: string, reporterId: string, reason: string, metadata?: ReportMetadata) {
  // The book in the library (or the library item the card links to), found or created
  const audiobook = await audiobookToReport(cardAsin, metadata);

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

  // Step 1: Find existing active request for this audiobook (never an access request: it owns no files, #624)
  const existingRequest = await prisma.request.findFirst({
    where: {
      audiobookId: audiobook.id,
      type: 'audiobook',
      deletedAt: null,
      accessRequest: false,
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
      ...(existingRequest?.userId === requester.userId && existingRequest?.preferredLanguage &&
        { preferredLanguage: existingRequest.preferredLanguage }),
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

/** A library item a card is owned through (another edition or a works sibling, #639) */
export type OwningLibraryItem = { asin: string; plexGuid: string };

/**
 * Batch query for open issues by ASINs (used for enrichment in audiobook-matcher). A card in
 * `ownedThrough` is in the set too when a report from it would meet an open issue
 * (reported-issue-book.ts): on the book linked to its library item, or on the book with that
 * item's ASIN (ignoring case). A card in `ownItemByCard` (its own ASIN matches that library item)
 * is in the set too when the book linked to its item has an open issue. One query either way.
 */
export async function getOpenIssuesByAsins(
  asins: string[],
  ownedThrough: Map<string, OwningLibraryItem> = new Map(),
  ownItemByCard: Map<string, string> = new Map()
): Promise<Set<string>> {
  const items = [...ownedThrough.values()];
  if (asins.length === 0 && items.length === 0 && ownItemByCard.size === 0) return new Set();

  const byAsin = { audibleAsin: { in: [...new Set([...asins, ...items.flatMap((i) => [i.asin, i.asin.toUpperCase()])])] } };
  const guids = [...new Set([...items.map((i) => i.plexGuid), ...ownItemByCard.values()])];
  const issues = await prisma.reportedIssue.findMany({
    where: {
      status: 'open',
      audiobook: guids.length === 0 ? byAsin : { OR: [byAsin, { absItemId: { in: guids } }, { plexGuid: { in: guids } }] },
    },
    select: {
      audiobook: {
        select: { audibleAsin: true, absItemId: true, plexGuid: true },
      },
    },
  });

  const keys = new Set<string>(); // ASINs (as stored), 'ASIN:' + upper-cased ASIN, 'GUID:' + linked item
  for (const { audiobook } of issues) {
    if (audiobook.audibleAsin) keys.add(audiobook.audibleAsin).add(`ASIN:${audiobook.audibleAsin.toUpperCase()}`);
    if (audiobook.absItemId) keys.add(`GUID:${audiobook.absItemId}`);
    if (audiobook.plexGuid) keys.add(`GUID:${audiobook.plexGuid}`);
  }
  const withIssue = new Set(asins.filter((asin) => keys.has(asin)));
  for (const [cardAsin, item] of ownedThrough) {
    if (keys.has(`GUID:${item.plexGuid}`) || keys.has(`ASIN:${item.asin.toUpperCase()}`)) withIssue.add(cardAsin);
  }
  for (const [cardAsin, guid] of ownItemByCard) {
    if (keys.has(`GUID:${guid}`)) withIssue.add(cardAsin);
  }
  return withIssue;
}

export { ReportedIssueError };

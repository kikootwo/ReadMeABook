/**
 * Component: Request Approval Service (approve / deny)
 * Documentation: documentation/admin-features/request-approval.md
 *
 * The one approve/deny path, shared by the admin route and the Discord Approve/Deny buttons.
 * Callers check who may decide (the route: requireAdmin; Discord: the linked account's
 * database role) and pass the admin's RMAB user ID. Every request returned has passed through
 * hidePlacementRecord, read right after the decision was written (so its status is the one the
 * decision set). Once a decision is written, the approval notification is queued and Discord is
 * told through the running-check facade, in the background: nothing here waits on Discord.
 * An access request (#624) whose book is in the library is granted (request-approval-access.ts):
 * no search, no download, at every entry. Every write states the flag the branch expects (the
 * grant's and each start's compare-and-set), so a row read without its flag is never searched.
 */

import { prisma } from '@/lib/db';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { syncDiscordApprovalDecision } from '@/lib/services/discord/discord-runtime';
import { RMABLogger } from '@/lib/utils/logger';
import { errorForLog } from '@/lib/utils/zod-validation';
import { chooseApprovalPick } from './request-approval-selection';
import { approveAccessRequest } from './request-approval-access';
import { guardTorrentSelection } from './download-selection-guard';
import { cancelSeriesDownloadIfNoActiveChildren } from './series-download-lifecycle';
import { jobWasQueued } from '@/lib/utils/job-queued-error';
import type { TorrentResult } from '@/lib/utils/ranking-algorithm';
import {
  claimFromApproval,
  claimWasKept,
  findApprovalRequest,
  readClaimed,
  startApprovedRequest,
  type ApprovalRequest,
  type ApprovedStatus,
} from './request-approval-start';

const logger = RMABLogger.create('RequestApproval');

export interface ApprovalInput {
  requestId: string;
  action: 'approve' | 'deny';
  /** The deciding admin's RMAB user ID (from the session, or the linked Discord account). */
  adminId: string;
  /** Web only: a release the admin picked in interactive search. */
  adminSelectedTorrent?: unknown;
  via: 'web' | 'discord' | 'api_token';
}

export type ApprovalResult =
  | {
      ok: true;
      action: 'approve';
      /** `available`: an access request was granted (nothing queued). */
      status: ApprovedStatus | 'available';
      /** Set only when an access request was granted; `accessTagged`: the requester's tag is on the item. */
      accessGranted?: true;
      accessTagged?: boolean;
      isEbook: boolean;
      /** Set when a release was downloaded directly. */
      pickSource: 'admin' | 'user' | null;
      /** Set when the stored pick was unusable and a search ran instead. */
      droppedPickReason: string | null;
      releaseDate: Date | null;
      request: ApprovalRequest;
    }
  | { ok: true; action: 'deny'; request: ApprovalRequest }
  | { ok: false; code: 'not_found' }
  | { ok: false; code: 'invalid_status'; currentStatus: string }
  /** The release source could not be reached; nothing changed (try again). */
  | { ok: false; code: 'source_unavailable'; error: string }
  /** The admin's own pick cannot be used. */
  | { ok: false; code: 'pick_rejected'; message: string };

/** Release day as shown on the request card ("May 5, 2027"; UTC day, like the gate) */
export function formatReleaseDay(releaseDate: Date | null): string {
  return releaseDate
    ? releaseDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : 'unknown';
}

/** Another decision or change won the claim: answer with what the row is now. */
async function claimLost(id: string): Promise<ApprovalResult> {
  const now = await prisma.request.findUnique({ where: { id }, select: { status: true, deletedAt: true } });
  if (!now || now.deletedAt) return { ok: false, code: 'not_found' };
  return { ok: false, code: 'invalid_status', currentStatus: now.status };
}

async function deny(existing: ApprovalRequest, input: ApprovalInput): Promise<ApprovalResult> {
  if (!(await claimFromApproval(existing.id, { status: 'denied' }))) return claimLost(existing.id);
  const request = await readClaimed(existing, { status: 'denied' });

  // If this request belonged to an unapproved SeriesDownload and no other active children remain,
  // mark the SeriesDownload cancelled.
  const seriesDownloadId = (existing as { seriesDownloadId?: string | null }).seriesDownloadId;
  if (seriesDownloadId) {
    await cancelSeriesDownloadIfNoActiveChildren(seriesDownloadId);
  }

  logger.info(`Request ${existing.id} denied by admin ${input.adminId}`, {
    requestId: existing.id,
    userId: existing.userId,
    audiobookTitle: existing.audiobook.title,
    adminId: input.adminId,
    via: input.via,
  });
  syncDiscordApprovalDecision(existing.id, 'denied');
  return { ok: true, action: 'deny', request };
}

async function approve(existing: ApprovalRequest, input: ApprovalInput): Promise<ApprovalResult> {
  // Series pack atomic approval: approving any awaiting_approval child approves all remaining
  // awaiting_approval siblings in the pack and starts the single pack download once.
  const seriesDownloadId = (existing as { seriesDownloadId?: string | null }).seriesDownloadId;
  if (seriesDownloadId) {
    const pack = await prisma.seriesDownload.findUnique({
      where: { id: seriesDownloadId },
    });
    if (pack && pack.status === 'awaiting_approval' && pack.selectedTorrent) {
      const guarded = await guardTorrentSelection(pack.selectedTorrent as unknown as TorrentResult);
      if (!guarded.ok) {
        return { ok: false, code: 'pick_rejected', message: guarded.error };
      }

      const awaitingChildren = await prisma.request.findMany({
        where: { seriesDownloadId, deletedAt: null, status: 'awaiting_approval' },
        select: { id: true },
      });
      const claimedIds = awaitingChildren.map((r) => r.id);
      const siblingIds = claimedIds.filter((id) => id !== existing.id);

      const claimedPack = await prisma.seriesDownload.updateMany({
        where: { id: seriesDownloadId, status: 'awaiting_approval' },
        data: { status: 'downloading', progress: 0 },
      });
      if (claimedPack.count === 0) return claimLost(existing.id);

      await prisma.request.updateMany({
        where: { id: { in: claimedIds }, deletedAt: null, status: 'awaiting_approval' },
        data: { status: 'downloading', progress: 0, approvalBypassedBy: null, updatedAt: new Date() },
      });

      try {
        await getJobQueueService().addDownloadSeriesPackJob(seriesDownloadId, guarded.value);
      } catch (err) {
        if (!jobWasQueued(err)) {
          await prisma.seriesDownload.updateMany({
            where: { id: seriesDownloadId, status: 'downloading' },
            data: { status: 'awaiting_approval', progress: 0 },
          }).catch(() => {});
          await prisma.request.updateMany({
            where: { id: { in: claimedIds }, deletedAt: null, status: 'downloading' },
            data: { status: 'awaiting_approval', progress: 0, updatedAt: new Date() },
          }).catch(() => {});
        }
        throw err;
      }

      const updated = await readClaimed(existing, { status: 'downloading' });
      await afterApproval(existing, updated, input, 'user');
      for (const siblingId of siblingIds) {
        syncDiscordApprovalDecision(siblingId, 'approved');
      }
      return {
        ok: true,
        action: 'approve',
        status: 'downloading',
        isEbook: false,
        pickSource: 'user',
        droppedPickReason: null,
        releaseDate: existing.releaseDate,
        request: updated,
      };
    }
  }
  const fromAccess = existing.accessRequest === true && existing.type === 'audiobook';
  if (fromAccess) {
    const access = await approveAccessRequest(existing, input.adminSelectedTorrent);
    if (access.kind === 'lost') return claimLost(existing.id);
    if (access.kind === 'pick_rejected') return { ok: false, code: 'pick_rejected', message: access.message };
    if (access.kind === 'granted') {
      logger.info(`Access request ${existing.id} granted by admin ${input.adminId}`, {
        requestId: existing.id,
        userId: existing.userId,
        audiobookTitle: existing.audiobook.title,
        adminId: input.adminId,
        via: input.via,
      });
      // No request_approved notification: the grant sent request_available
      syncDiscordApprovalDecision(existing.id, 'approved');
      return {
        ok: true,
        action: 'approve',
        status: 'available',
        accessGranted: true,
        accessTagged: access.tagged,
        isEbook: false,
        pickSource: null,
        droppedPickReason: null,
        releaseDate: existing.releaseDate,
        request: access.request,
      };
    }
    // normal: the book left the library; approved like any other request below (its claim clears the flag)
  }
  const pick = await chooseApprovalPick(existing, input.adminSelectedTorrent);
  if (pick.kind === 'unavailable') return { ok: false, code: 'source_unavailable', error: pick.error };
  if (pick.kind === 'rejected') return { ok: false, code: 'pick_rejected', message: pick.message };

  const isEbook = existing.type === 'ebook';
  if (pick.kind === 'download') {
    logger.info(`Request ${existing.id} has ${pick.source}-selected torrent, starting download`, {
      requestId: existing.id,
      userId: existing.userId,
      adminId: input.adminId,
      type: existing.type,
      source: pick.release?.source,
    });
  }

  const pickSource = pick.kind === 'download' ? pick.source : null;
  let started: Awaited<ReturnType<typeof startApprovedRequest>>;
  try {
    started = await startApprovedRequest(existing, pick, input.adminId, fromAccess);
  } catch (error) {
    // The work could not be queued and the row could not be put back: it is approved all the same
    if (claimWasKept(error)) await afterApproval(existing, existing, input, pickSource);
    throw error;
  }
  if (!started.claimed) return claimLost(existing.id);
  await afterApproval(existing, started.request, input, pickSource);

  return {
    ok: true,
    action: 'approve',
    status: started.status,
    isEbook,
    pickSource,
    droppedPickReason: pick.kind === 'search' ? pick.droppedPickReason : null,
    releaseDate: existing.releaseDate,
    request: started.request,
  };
}

/** After an approval is written: the approval notification, the log line, the Discord update. Never throws. */
async function afterApproval(
  existing: ApprovalRequest,
  request: ApprovalRequest,
  input: ApprovalInput,
  pickSource: 'admin' | 'user' | null
): Promise<void> {
  const isEbook = existing.type === 'ebook';
  const title = request.audiobook?.title ?? existing.audiobook.title;
  const author = request.audiobook?.author ?? existing.audiobook.author;
  try {
    // Send notification for manual approval
    await getJobQueueService().addNotificationJob(
      'request_approved',
      existing.id,
      isEbook ? `${title} (Ebook)` : title,
      author,
      existing.user.plexUsername || 'Unknown User'
    );
  } catch (error) {
    logger.error('Failed to queue notification', { error: errorForLog(error) });
  }

  logger.info(pickSource
    ? `Request ${existing.id} approved by admin ${input.adminId}, downloading ${pickSource}-selected torrent`
    : `Request ${existing.id} approved by admin ${input.adminId}`, {
    requestId: existing.id,
    userId: existing.userId,
    audiobookTitle: title,
    adminId: input.adminId,
    type: existing.type,
    via: input.via,
    ...(pickSource ? { torrentSource: pickSource } : {}),
  });
  syncDiscordApprovalDecision(existing.id, 'approved');
}

/**
 * Approves or denies a request in awaiting_approval. A missing or deleted request is
 * `not_found`; any other status (including a decision made a moment earlier elsewhere) is
 * `invalid_status`. Errors (database, job queue) are thrown after any rollback.
 */
export async function decideRequestApproval(input: ApprovalInput): Promise<ApprovalResult> {
  const existing = await findApprovalRequest({ id: input.requestId, deletedAt: null });
  if (!existing) return { ok: false, code: 'not_found' };
  if (existing.status !== 'awaiting_approval') {
    return { ok: false, code: 'invalid_status', currentStatus: existing.status };
  }
  return input.action === 'approve' ? approve(existing, input) : deny(existing, input);
}

/** The web route's success message for an approval (unchanged wording). */
export function approvalMessage(result: Extract<ApprovalResult, { ok: true; action: 'approve' }>): string {
  if (result.accessGranted) return 'Access granted: the book is already in the library';
  if (result.pickSource) {
    return result.pickSource === 'admin'
      ? 'Request approved and download started with admin-selected torrent'
      : 'Request approved and download started with pre-selected torrent';
  }
  const searchMessage = result.status === 'awaiting_release'
    ? `Request approved; it will be searched on its release date (${formatReleaseDay(result.releaseDate)})`
    : result.isEbook
      ? 'Ebook request approved and ebook search job triggered'
      : 'Request approved and search job triggered';
  return result.droppedPickReason
    ? `The user's selected release could not be used (${result.droppedPickReason}). ${searchMessage} instead.`
    : searchMessage;
}

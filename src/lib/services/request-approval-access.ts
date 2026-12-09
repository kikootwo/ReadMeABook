/**
 * Component: Request Approval: access requests (a book already in the library, #624)
 * Documentation: documentation/admin-features/request-approval.md
 *
 * Approving an access request grants it: one compare-and-set to `available` (approval record
 * cleared), the book's library item id filled when missing, the `request_available` notification,
 * then the Audiobookshelf delivery step for this one book, which adds the requester's tag (never the
 * Explicit flag). Never a search, never a download. Whether the book is in the library is decided by
 * `libraryHolding` (library-access.service.ts), the same test the creator used: an exact ASIN match
 * or a request row; a looser match is not. If the book left the library, the request is approved
 * like any other, and the approval's own claim clears the flag (request-approval-start.ts).
 */

import { prisma } from '@/lib/db';
import { getConfigService } from '@/lib/services/config.service';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { AVAILABLE_DATA } from '@/lib/services/library/match-requests';
import { grantable, libraryHolding, type LibraryHolding } from '@/lib/services/library-access.service';
import { applyItemMarks, isRequesterTaggingOn } from '@/lib/services/audiobookshelf/requester-tags';
import { loadRequesterTagMap } from '@/lib/services/audiobookshelf/requester-tag-users';
import { RMABLogger } from '@/lib/utils/logger';
import { errorForLog } from '@/lib/utils/zod-validation';
import { findApprovalRequest, readClaimed, type ApprovalRequest } from './request-approval-start';

const moduleLogger = RMABLogger.create('RequestApproval');

/** Still a waiting access request (the compare-and-set's condition). */
export const WAITING_ACCESS = { status: 'awaiting_approval', deletedAt: null, accessRequest: true } as const;

export const ACCESS_PICK_REJECTED =
  'This asks for access to a book already in the library: approve it without a release.';

export type GrantResult =
  /** `tagged`: the requester's tag was written to (or already on) the book's Audiobookshelf item. */
  | { kind: 'granted'; request: ApprovalRequest; tagged: boolean }
  /** Another decision, a delete or a withdraw won; or it is not a waiting access request. */
  | { kind: 'lost' }
  /** The book is no longer in the library (or only a looser match holds it): nothing written. */
  | { kind: 'not_in_library' };

type Book = ApprovalRequest['audiobook'];

const bookKey = (book: Book) => ({ asin: book.audibleAsin || '', title: book.title, author: book.author, narrator: book.narrator || undefined });

/** The requester's tag for this one book. A failed write never undoes the grant (the next scan's repair retries). */
async function tagGrantedBook(book: Book, userId: string, logger: RMABLogger): Promise<boolean> {
  try {
    const tagging = await isRequesterTaggingOn();
    // An access request never sets the Explicit flag (#624): the tag only
    const result = await applyItemMarks({ deliveredBookIds: [book.id], listedItems: [], logger, tagging, explicit: false });
    if (!tagging || result.failed > 0 || result.tagged + result.alreadyTagged === 0) return false;
    return (await loadRequesterTagMap()).tagByUser.has(userId);
  } catch (error) {
    logger.error(`Requester tag for granted access to book ${book.id} not written`, { error: errorForLog(error) });
    return false;
  }
}

/** Grants a waiting access request whose book is in the library (`holding`, when the caller already decided it). */
export async function grantAccessRequest(
  requestId: string,
  logger: RMABLogger = moduleLogger,
  holding?: LibraryHolding
): Promise<GrantResult> {
  const existing = await findApprovalRequest({ id: requestId, ...WAITING_ACCESS });
  if (!existing) return { kind: 'lost' };
  const book = existing.audiobook;
  const held = holding ?? (await libraryHolding(bookKey(book)));
  if (!grantable(held)) return { kind: 'not_in_library' };
  // Read before the compare-and-set: a failure here leaves the request waiting, nothing changed
  const abs = (await getConfigService().get('system.backend_mode')) === 'audiobookshelf';

  const data = { ...AVAILABLE_DATA(), approvalBypassedBy: null };
  const { count } = await prisma.request.updateMany({ where: { id: requestId, ...WAITING_ACCESS }, data });
  if (count !== 1) return { kind: 'lost' };

  // Only the exactly matched item: its id is never taken from a looser match
  if (held.via === 'library') {
    const missing = abs ? (!book.absItemId && { absItemId: held.plexGuid }) : (!book.plexGuid && { plexGuid: held.plexGuid });
    if (missing) {
      await prisma.audiobook.update({ where: { id: book.id }, data: { ...missing, updatedAt: new Date() } }).catch((error) => {
        logger.error(`Library item id of book ${book.id} not saved`, { error: errorForLog(error) });
      });
    }
  }
  const username = existing.user.plexUsername || 'Unknown User';
  logger.info(`Granted ${username} access to "${book.title}" (already in the library)`, { requestId });

  await getJobQueueService()
    .addNotificationJob('request_available', requestId, book.title, book.author, username, undefined, 'audiobook')
    .catch((error) => logger.error('Failed to queue notification', { error: errorForLog(error) }));

  const tagged = abs ? await tagGrantedBook(book, existing.userId, logger) : false;
  const request = await readClaimed(existing, data as Partial<ApprovalRequest>);
  return { kind: 'granted', request, tagged };
}

export type AccessApproval =
  | { kind: 'granted'; request: ApprovalRequest; tagged: boolean }
  | { kind: 'lost' }
  | { kind: 'pick_rejected'; message: string }
  /** The book left the library: approve it as a normal request; its claim clears the flag. Nothing written yet. */
  | { kind: 'normal' };

/** Approval of a waiting access request (every entry: web, bulk, Discord, API token). */
export async function approveAccessRequest(existing: ApprovalRequest, adminSelectedTorrent: unknown): Promise<AccessApproval> {
  const holding = await libraryHolding(bookKey(existing.audiobook));
  if (grantable(holding)) {
    if (adminSelectedTorrent) return { kind: 'pick_rejected', message: ACCESS_PICK_REJECTED };
    const grant = await grantAccessRequest(existing.id, moduleLogger, holding);
    // not_in_library cannot happen with a grantable holding passed in
    return grant.kind === 'granted' ? grant : { kind: 'lost' };
  }
  moduleLogger.info(`Access request ${existing.id}: the book is no longer in the library; approving it as a normal request`, { requestId: existing.id });
  return { kind: 'normal' };
}

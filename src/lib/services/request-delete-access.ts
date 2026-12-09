/**
 * Component: Request Delete: access requests (#624)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * An access request owns no file: deleting it soft-deletes the row only, whatever its history.
 * No download cleanup, no folder removal, no backend item delete, no library record cleanup, no
 * book reset. Ebook requests linked to it keep today's rule (undelivered ones are soft-deleted,
 * delivered ones stay, unlinked); parentless ebook requests on the book are left alone.
 * When another delete removes the book's library copy, its granted access requests move on in the
 * same transaction (afterLibraryRemovalData, as the scan's removal sweep): no longer `available`.
 */

import { prisma } from '../db';
import { RMABLogger } from '../utils/logger';
import { isDelivered, keepDeliveredChildren, type ChildRequests } from './request-delete-children';
import { refreshDiscordRequestCards } from './discord/discord-runtime';
import { isAudioFilename } from '../utils/files-hash';
import type { LibraryFilesOutcome } from './request-delete-files';
import { ACCESS_REQUEST_KEPT_REASON } from '../constants/access-request';

const logger = RMABLogger.create('RequestDelete');

export { ACCESS_REQUEST_KEPT_REASON };

/**
 * True for an audiobook access request (the delete guard's condition), download records or not:
 * a flagged row never owns the book's files, library item or torrent.
 */
export function isRowOnlyDelete(request: { accessRequest?: boolean }, isEbook: boolean): boolean {
  return !isEbook && request.accessRequest === true;
}

/**
 * After a delete removed the library copy: true when no audio is left in the book folder (main's
 * removal sweep then fails a request; audio left, or a kept folder that may hold it: back to downloaded).
 */
export function audioGoneAfterDelete(outcome: Extract<LibraryFilesOutcome, { kind: 'removed' | 'gone' | 'none' }>): boolean {
  if (outcome.kind === 'none') return true;
  return !(outcome.kept ?? []).some((file) => file.name.endsWith('/') || isAudioFilename(file.name));
}

/** Ebook requests linked to the access request (never parentless siblings), split as the full delete splits them. */
async function linkedChildren(requestId: string): Promise<ChildRequests> {
  const rows = await prisma.request.findMany({
    where: { deletedAt: null, parentRequestId: requestId },
    select: { id: true, status: true, completedAt: true, placedEbookFiles: true },
  });
  const children: ChildRequests = { delivered: [], undelivered: [], survivorFolder: null };
  for (const child of rows ?? []) (isDelivered(child) ? children.delivered : children.undelivered).push(child.id);
  return children;
}

/**
 * Deletes an access request's row (and its linked children by today's rule). Files are never touched.
 * Compare-and-set on the flag: null, nothing written, when the row is no longer an active access
 * request (an approval cleared the flag after the caller's load); the caller then deletes it as what it is now.
 */
export async function deleteAccessRequestRow(requestId: string, adminUserId: string) {
  const claimed = await prisma.request.updateMany({
    where: { id: requestId, accessRequest: true, deletedAt: null },
    data: { deletedAt: new Date(), deletedBy: adminUserId },
  });
  if (claimed.count === 0) return null;
  const children = await linkedChildren(requestId);
  await keepDeliveredChildren(children, adminUserId);
  logger.info(`Access request ${requestId} soft-deleted by admin ${adminUserId}; the book and its files stay`);
  for (const id of [requestId, ...children.undelivered]) refreshDiscordRequestCards(id);
  return {
    success: true,
    message: `Request deleted; files kept: ${ACCESS_REQUEST_KEPT_REASON}`,
    filesDeleted: false,
    filesKeptReason: ACCESS_REQUEST_KEPT_REASON,
    torrentsRemoved: 0,
    torrentsKeptSeeding: 0,
    torrentsKeptUnlimited: 0,
    torrentsKeptShared: 0,
    torrentsKeptNotOwned: 0,
  };
}

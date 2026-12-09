/**
 * Component: Request Delete: access requests (#624)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * An access request that never downloaded owns no file: deleting it soft-deletes the row only.
 * No download cleanup, no folder removal, no backend item delete, no library record cleanup, no
 * book reset. Ebook requests linked to it keep today's rule (undelivered ones are soft-deleted,
 * delivered ones stay, unlinked); parentless ebook requests on the book are left alone.
 */

import { prisma } from '../db';
import { RMABLogger } from '../utils/logger';
import { isDelivered, keepDeliveredChildren, type ChildRequests } from './request-delete-children';
import { refreshDiscordRequestCards } from './discord/discord-runtime';

const logger = RMABLogger.create('RequestDelete');

export const ACCESS_REQUEST_KEPT_REASON = 'it is an access request: the book stays in the library';

/** True for an audiobook access request with no download record (the delete guard's condition). */
export function isRowOnlyDelete(request: { accessRequest?: boolean; _count?: { downloadHistory: number } }, isEbook: boolean): boolean {
  return !isEbook && request.accessRequest === true && request._count?.downloadHistory === 0;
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

/** Deletes an access request's row (and its linked children by today's rule). Files are never touched. */
export async function deleteAccessRequestRow(requestId: string, adminUserId: string) {
  const children = await linkedChildren(requestId);
  await keepDeliveredChildren(children, adminUserId);
  await prisma.request.update({ where: { id: requestId }, data: { deletedAt: new Date(), deletedBy: adminUserId } });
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

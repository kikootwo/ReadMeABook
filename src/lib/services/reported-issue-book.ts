/**
 * Component: Reported Issue: the book a report is recorded against
 * Documentation: documentation/admin-features/request-deletion.md
 */

import { prisma } from '@/lib/db';
import { findPlexMatch } from '@/lib/utils/audiobook-matcher';
import { RMABLogger } from '@/lib/utils/logger';
import { coverForRequestedBook, detailsForNewBook, lookUpBookDetails, type BookDetailsSource } from '@/lib/services/request-book-details';
import { ReportedIssueError } from '@/lib/services/reported-issue-error';

const logger = RMABLogger.create('ReportedIssue');

export type ReportMetadata = { title?: string; author?: string; coverArtUrl?: string; plexGuid?: string };
type Details = Omit<ReportMetadata, 'plexGuid'>;

/**
 * The audiobooks row an issue is recorded against. One rule: the row the scanner linked to the card's
 * library item (`absItemId`/`plexGuid`) first, in every case, so a replace finds its request (several:
 * the one with a request that is not deleted, the oldest first). The library item is the one matching
 * the card's own ASIN (`findPlexMatch`), else the one the card links by `plexGuid` (owned through
 * another edition, #639). With no linked row:
 * 1. The card's own ASIN is in the library: the row with that ASIN (found or created), as before #639.
 * 2. The card is owned through another item: the row with the item's ASIN, matched ignoring case
 *    (found, else created with the ASIN trimmed as the library has it: request creation stores ASINs
 *    as given, and the replace path finds the library item by that exact ASIN), with the item's own
 *    title/author as the fallback details (never the card's).
 * 3. No library item, or an owning item with no ASIN: a 404.
 */
export async function audiobookToReport(cardAsin: string, metadata?: ReportMetadata) {
  const { plexGuid, ...sent } = metadata ?? {};
  const plexMatch = await findPlexMatch({ asin: cardAsin, title: sent.title || '', author: sent.author || '' });
  if (plexMatch) {
    const linked = await linkedBook(plexMatch.plexGuid);
    if (linked) {
      logger.info(`Reporting against book ${linked.id}, linked to library item ${plexMatch.plexGuid}`);
      return linked;
    }
    const audiobook = await prisma.audiobook.findFirst({ where: { audibleAsin: cardAsin } });
    return audiobook ?? createBook(cardAsin, sent);
  }

  const item = plexGuid ? await prisma.plexLibrary.findUnique({ where: { plexGuid }, select: { asin: true, title: true, author: true } }) : null;
  if (!item || !plexGuid) throw notInLibrary();

  const linked = await linkedBook(plexGuid);
  if (linked) {
    logger.info(`Reporting against book ${linked.id}, linked to library item ${plexGuid}`);
    return linked;
  }

  const itemAsin = item.asin?.trim();
  if (!itemAsin) throw notInLibrary();
  logger.info(`Reporting against the book with ASIN ${itemAsin} of library item ${plexGuid}`);
  const audiobook = await prisma.audiobook.findFirst({
    where: { audibleAsin: { equals: itemAsin, mode: 'insensitive' } },
    orderBy: { createdAt: 'asc' },
  });
  return audiobook ?? createBook(itemAsin, { title: item.title, author: item.author });
}

/** The row linked to a library item: one with an audiobook request that is not deleted first, then the oldest */
async function linkedBook(guid: string) {
  const rows = await prisma.audiobook.findMany({
    where: { OR: [{ absItemId: guid }, { plexGuid: guid }] },
    orderBy: { createdAt: 'asc' },
    include: { _count: { select: { requests: { where: { type: 'audiobook', deletedAt: null } } } } },
  });
  return rows.find((r) => r._count.requests > 0) ?? rows[0] ?? null;
}

/** A new row for the reported book: details from the Audible lookup, the given ones only when it has none */
async function createBook(asin: string, fallback: Details) {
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
  const audiobook = await prisma.audiobook.create({
    data: {
      audibleAsin: asin,
      title: details.title,
      author: details.author,
      // A sent cover only if an Audible image
      coverArtUrl: coverForRequestedBook(lookedUp, fallback.coverArtUrl),
      status: 'requested',
    },
  });
  logger.info(`Created audiobook record for ASIN ${asin} to link reported issue`);
  return audiobook;
}

function notInLibrary() {
  return new ReportedIssueError('This audiobook is not currently in your library', 404);
}

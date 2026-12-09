/**
 * Component: Watched Lists Service
 * Documentation: documentation/features/watched-lists.md
 *
 * Checks watched series and watched authors for new releases.
 * Deduplicates results using the works table, checks against user's library,
 * and auto-creates requests via the shared request-creator service.
 * Follows the same pattern as goodreads-sync.service.ts.
 */

import { prisma } from '@/lib/db';
import { AudibleAudiobook } from '@/lib/integrations/audible.service';
import { scrapeSeriesPage } from '@/lib/integrations/audible-series';
import { createRequestForUser } from '@/lib/services/request-creator.service';
import { getSiblingAsins } from '@/lib/services/works.service';
import { booksForWatch, delay, healDedupeAndPersist, scanAuthorLegs } from '@/lib/services/watched-lists-releases';
import { editionsByCard, isCardOwned, withEditionAsins, type CardEditions } from '@/lib/utils/collapsed-card-editions';
import { RMABLogger } from '@/lib/utils/logger';
import { SYNC_USER_SELECT, withoutDeletedUsers } from '@/lib/utils/deleted-user-skip';

const logger = RMABLogger.create('WatchedLists');

/** Max books to process per series (avoid excessively long runs) */
const MAX_BOOKS_PER_SERIES = 200;

/** Delay between scrapes to avoid rate limiting (ms) */
const SCRAPE_DELAY_MS = 2000;

export interface WatchedListsSyncStats {
  seriesChecked: number;
  authorsChecked: number;
  booksFound: number;
  requestsCreated: number;
  skippedOwned: number;
  skippedExisting: number;
  /** New-releases-only watches: books released before the cutoff, or undated */
  skippedBeforeCutoff: number;
  errors: number;
}

export interface WatchedListsSyncOptions {
  /** Process only this specific user (for targeted sync) */
  userId?: string;
  /** Process only this specific series (for immediate sync on watch) */
  seriesAsin?: string;
  /** Process only this specific author (for immediate sync on watch) */
  authorAsin?: string;
}

/**
 * Process all watched series and authors: scrape for new releases,
 * deduplicate, check library ownership, and create requests.
 * Called from the check_watched_lists processor.
 */
export async function processWatchedLists(
  jobLogger?: ReturnType<typeof RMABLogger.forJob>,
  options: WatchedListsSyncOptions = {}
): Promise<WatchedListsSyncStats> {
  const log = jobLogger || logger;
  const stats: WatchedListsSyncStats = {
    seriesChecked: 0,
    authorsChecked: 0,
    booksFound: 0,
    requestsCreated: 0,
    skippedOwned: 0,
    skippedExisting: 0,
    skippedBeforeCutoff: 0,
    errors: 0,
  };

  // A targeted check (a watch just added) runs only the pass for that series or author
  const targeted = !!(options.seriesAsin || options.authorAsin);
  if (!targeted || options.seriesAsin) await processAllWatchedSeries(log, stats, options);
  if (!targeted || options.authorAsin) await processAllWatchedAuthors(log, stats, options);

  log.info('Watched lists sync complete', {
    seriesChecked: stats.seriesChecked,
    authorsChecked: stats.authorsChecked,
    booksFound: stats.booksFound,
    requestsCreated: stats.requestsCreated,
    skippedOwned: stats.skippedOwned,
    skippedExisting: stats.skippedExisting,
    skippedBeforeCutoff: stats.skippedBeforeCutoff,
    errors: stats.errors,
  });

  return stats;
}

// ---------------------------------------------------------------------------
// Watched Series
// ---------------------------------------------------------------------------

async function processAllWatchedSeries(
  log: ReturnType<typeof RMABLogger.forJob> | ReturnType<typeof RMABLogger.create>,
  stats: WatchedListsSyncStats,
  options: WatchedListsSyncOptions
): Promise<void> {
  const whereClause: any = {};
  if (options.userId) whereClause.userId = options.userId;
  if (options.seriesAsin) whereClause.seriesAsin = options.seriesAsin;
  // A deleted user's watches get no scrape, request or write (#504)
  const watchedSeries = withoutDeletedUsers(
    await prisma.watchedSeries.findMany({ where: whereClause, include: { user: { select: SYNC_USER_SELECT } } }),
    'watched series',
    log
  );

  if (watchedSeries.length === 0) {
    log.info('No watched series to process');
    return;
  }

  // Group by seriesAsin to avoid re-scraping the same series for multiple users
  const seriesByAsin = new Map<string, typeof watchedSeries>();
  for (const ws of watchedSeries) {
    const list = seriesByAsin.get(ws.seriesAsin) || [];
    list.push(ws);
    seriesByAsin.set(ws.seriesAsin, list);
  }

  log.info(`Processing ${seriesByAsin.size} unique watched series (${watchedSeries.length} total subscriptions)`);

  for (const [seriesAsin, subscriptions] of seriesByAsin) {
    try {
      await processSeriesForUsers(seriesAsin, subscriptions, log, stats);
    } catch (error) {
      stats.errors++;
      log.error(`Failed to process watched series ${seriesAsin}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Rate limit between series
    await delay(SCRAPE_DELAY_MS);
  }
}

async function processSeriesForUsers(
  seriesAsin: string,
  subscriptions: Array<{ id: string; seriesTitle: string; newReleasesSince?: Date | null; user: { id: string; plexUsername: string } }>,
  log: ReturnType<typeof RMABLogger.forJob> | ReturnType<typeof RMABLogger.create>,
  stats: WatchedListsSyncStats
): Promise<void> {
  const title = subscriptions[0].seriesTitle;
  log.info(`Scraping watched series: "${title}" (${seriesAsin})`);

  // Scrape all pages of the series (up to MAX_BOOKS_PER_SERIES rows as listed, before the
  // language filter hides any: a fully hidden page is not the end of the series)
  const allBooks: AudibleAudiobook[] = [];
  let rowsSeen = 0;
  let page = 1;
  let hasMore = true;

  while (hasMore && rowsSeen < MAX_BOOKS_PER_SERIES) {
    const result = await scrapeSeriesPage(seriesAsin, page);
    const rows = result ? (result.rawCount ?? result.books.length) : 0;
    if (!result || rows === 0) break;

    allBooks.push(...result.books);
    rowsSeen += rows;
    hasMore = result.hasMore;
    page++;

    if (hasMore) await delay(1000);
  }

  if (allBooks.length === 0 && rowsSeen > 0) {
    // The language filter hid every book: the series was checked, nothing to request
    log.info(`All ${rowsSeen} books in series "${title}" are in other languages (hidden by the language filter); nothing to request`);
    await markSeriesChecked(subscriptions);
    stats.seriesChecked++;
    return;
  }

  if (allBooks.length === 0) {
    log.info(`No books found for series "${title}"`);
    stats.seriesChecked++;
    return;
  }

  stats.booksFound += allBooks.length;
  if (hasMore && rowsSeen >= MAX_BOOKS_PER_SERIES && subscriptions.some((s) => s.newReleasesSince != null)) {
    log.warn(`Series "${title}" has more than ${MAX_BOOKS_PER_SERIES} books; only the first ${MAX_BOOKS_PER_SERIES} in series order are checked, so new-only watches may miss its newest books`);
  }

  // Heal wrongly linked volumes, then deduplicate (dedup groups are persisted fire-and-forget)
  const deduped = await healDedupeAndPersist(allBooks, { seriesAsin });

  // For each user watching this series, create requests (new-only watches: released since their cutoff)
  for (const subscription of subscriptions) {
    await createRequestsForUser(
      subscription.user.id,
      subscription.user.plexUsername,
      booksForWatch(deduped.books, subscription, `"${title}" for ${subscription.user.plexUsername}`, stats, log),
      editionsByCard(deduped.groups),
      log,
      stats
    );

    await markSeriesChecked([subscription]);
  }

  stats.seriesChecked++;
}

/** Update lastCheckedAt on each watch */
async function markSeriesChecked(subscriptions: Array<{ id: string }>): Promise<void> {
  for (const subscription of subscriptions) {
    await prisma.watchedSeries.update({
      where: { id: subscription.id },
      data: { lastCheckedAt: new Date() },
    }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Watched Authors
// ---------------------------------------------------------------------------

async function processAllWatchedAuthors(
  log: ReturnType<typeof RMABLogger.forJob> | ReturnType<typeof RMABLogger.create>,
  stats: WatchedListsSyncStats,
  options: WatchedListsSyncOptions
): Promise<void> {
  const whereClause: any = {};
  if (options.userId) whereClause.userId = options.userId;
  if (options.authorAsin) whereClause.authorAsin = options.authorAsin;
  // A deleted user's watches get no scrape, request or write (#504)
  const watchedAuthors = withoutDeletedUsers(
    await prisma.watchedAuthor.findMany({ where: whereClause, include: { user: { select: SYNC_USER_SELECT } } }),
    'watched authors',
    log
  );

  if (watchedAuthors.length === 0) {
    log.info('No watched authors to process');
    return;
  }

  // Group by authorAsin to avoid re-scraping the same author for multiple users
  const authorsByAsin = new Map<string, typeof watchedAuthors>();
  for (const wa of watchedAuthors) {
    const list = authorsByAsin.get(wa.authorAsin) || [];
    list.push(wa);
    authorsByAsin.set(wa.authorAsin, list);
  }

  log.info(`Processing ${authorsByAsin.size} unique watched authors (${watchedAuthors.length} total subscriptions)`);

  for (const [authorAsin, subscriptions] of authorsByAsin) {
    try {
      await processAuthorForUsers(authorAsin, subscriptions, log, stats);
    } catch (error) {
      stats.errors++;
      log.error(`Failed to process watched author ${authorAsin}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Rate limit between authors
    await delay(SCRAPE_DELAY_MS);
  }
}

async function processAuthorForUsers(
  authorAsin: string,
  subscriptions: Array<{ id: string; authorName: string; newReleasesSince?: Date | null; user: { id: string; plexUsername: string } }>,
  log: ReturnType<typeof RMABLogger.forJob> | ReturnType<typeof RMABLogger.create>,
  stats: WatchedListsSyncStats
): Promise<void> {
  const authorName = subscriptions[0].authorName;
  log.info(`Scraping watched author: "${authorName}" (${authorAsin})`);

  // Entire-catalog watchers: relevance scan as always; new-only watchers: newest-first scan to the cutoff
  const scan = await scanAuthorLegs(authorName, authorAsin, subscriptions, log);

  if (scan.found === 0) {
    log.info(`No books found for author "${authorName}"`);
    stats.authorsChecked++;
    return;
  }

  stats.booksFound += scan.found;

  // For each user watching this author, create requests from the scan for their mode
  for (const subscription of subscriptions) {
    await createRequestsForUser(
      subscription.user.id,
      subscription.user.plexUsername,
      booksForWatch(scan.booksFor(subscription), subscription, `"${authorName}" for ${subscription.user.plexUsername}`, stats, log),
      editionsByCard(scan.groupsFor(subscription)),
      log,
      stats
    );

    // Update lastCheckedAt
    await prisma.watchedAuthor.update({
      where: { id: subscription.id },
      data: { lastCheckedAt: new Date() },
    }).catch(() => {});
  }

  stats.authorsChecked++;
}

// ---------------------------------------------------------------------------
// Shared: Create requests for a user from a list of books
// ---------------------------------------------------------------------------

async function createRequestsForUser(
  userId: string,
  username: string,
  books: AudibleAudiobook[],
  editions: CardEditions,
  log: ReturnType<typeof RMABLogger.forJob> | ReturnType<typeof RMABLogger.create>,
  stats: WatchedListsSyncStats
): Promise<void> {
  // Filter to books that have an ASIN
  const booksWithAsin = books.filter(b => b.asin);
  if (booksWithAsin.length === 0) return;

  // Batch check: which ASINs are already in library (direct + sibling expansion), editions merged into a card included
  const ownedAsins = await getOwnedAsins(withEditionAsins(booksWithAsin.map(b => b.asin), editions));

  for (const book of booksWithAsin) {
    // Skip if user already owns this (direct, via sibling ASIN, or via an edition merged into the card)
    if (isCardOwned(book.asin, ownedAsins, editions)) {
      stats.skippedOwned++;
      continue;
    }

    try {
      const result = await createRequestForUser(userId, {
        asin: book.asin,
        title: book.title,
        author: book.author,
        narrator: book.narrator,
        description: book.description,
        coverArtUrl: book.coverArtUrl,
      }, { automatic: true });

      if (result.success) {
        stats.requestsCreated++;
        log.info(`Auto-requested "${book.title}" by ${book.author} for ${username}`);
      } else {
        // already_available, being_processed, duplicate, ignored, cancelled_by_user, retry_not_due, removed_from_library — all expected
        stats.skippedExisting++;
      }
    } catch (error) {
      log.error(`Failed to create request for "${book.title}" for ${username}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Get the set of ASINs that are already in the library (direct match + sibling expansion).
 */
async function getOwnedAsins(asins: string[]): Promise<Set<string>> {
  const owned = new Set<string>();

  // Direct library lookup
  const libraryItems = await prisma.plexLibrary.findMany({
    where: { asin: { in: asins } },
    select: { asin: true },
  });
  for (const item of libraryItems) {
    if (item.asin) owned.add(item.asin);
  }

  // Sibling expansion via works table
  try {
    const siblingMap = await getSiblingAsins(asins);
    if (siblingMap.size > 0) {
      const allSiblings = new Set<string>();
      for (const siblings of siblingMap.values()) {
        for (const s of siblings) allSiblings.add(s);
      }

      if (allSiblings.size > 0) {
        const siblingLibrary = await prisma.plexLibrary.findMany({
          where: { asin: { in: [...allSiblings] } },
          select: { asin: true },
        });

        for (const item of siblingLibrary) {
          if (item.asin) {
            // Mark the original ASIN as owned (not the sibling)
            for (const [originalAsin, siblings] of siblingMap) {
              if (siblings.includes(item.asin)) {
                owned.add(originalAsin);
              }
            }
          }
        }
      }
    }
  } catch {
    // Works table expansion is best-effort
  }

  return owned;
}

/**
 * Component: Owned Check for Collapsed Cards
 * Documentation: documentation/integrations/audible.md
 *
 * Local dedup collapses several editions into one card (the representative). The owned check sees
 * every edition merged into the card: the card is owned when any of them, or a works sibling of
 * one, is in the library. Covers display-only groups and groups whose background persist has not
 * landed. Uses only the groups the view merged; the card keeps the representative's data.
 */

import { prisma } from '@/lib/db';
import { getSiblingAsins } from '@/lib/services/works.service';
import type { OwningLibraryItem } from '@/lib/services/reported-issue.service';
import type { DedupGroup } from './deduplicate-audiobooks';
import { RMABLogger } from './logger';

const logger = RMABLogger.create('CollapsedCardEditions');

/** Card ASIN (the group's representative) -> the other ASINs local dedup merged into that card */
export type CardEditions = ReadonlyMap<string, string[]>;

export function editionsByCard(groups: DedupGroup[]): Map<string, string[]> {
  const editions = new Map<string, string[]>();
  for (const group of groups) {
    const others = (group.allAsins ?? []).filter((asin) => asin !== group.canonicalAsin);
    if (others.length > 0) editions.set(group.canonicalAsin, others);
  }
  return editions;
}

/** The card ASINs plus every edition merged into them, for one owned lookup */
export function withEditionAsins(asins: string[], editions: CardEditions): string[] {
  return [...new Set(asins.flatMap((asin) => [asin, ...(editions.get(asin) ?? [])]))];
}

/** Owned when the card's own ASIN or any edition merged into it is in `owned` */
export function isCardOwned(asin: string, owned: ReadonlySet<string>, editions: CardEditions): boolean {
  return owned.has(asin) || (editions.get(asin) ?? []).some((edition) => owned.has(edition));
}

interface MatchedCard {
  asin: string;
  isAvailable: boolean;
  plexGuid: string | null;
}

/**
 * Catalog views: an unmatched card becomes available when a merged edition (else a works sibling
 * of one) is in the library; `plexGuid` follows that library item. Returns card ASIN -> that
 * library item (its issue state, #639). Best-effort: on error nothing changes.
 */
export async function markOwnedViaEditions(cards: MatchedCard[], editions: CardEditions): Promise<Map<string, OwningLibraryItem>> {
  const libraryItemByCard = new Map<string, OwningLibraryItem>();
  const pending = cards.filter((card) => !card.isAvailable && editions.has(card.asin));
  if (pending.length === 0) return libraryItemByCard;

  try {
    const merged = [...new Set(pending.flatMap((card) => editions.get(card.asin)!))];
    const siblings = await getSiblingAsins(merged);
    const candidates = new Set(merged);
    for (const list of siblings.values()) list.forEach((asin) => candidates.add(asin));

    const items = await prisma.plexLibrary.findMany({
      where: { asin: { in: [...candidates] } },
      select: { asin: true, plexGuid: true },
    });
    const itemByAsin = new Map<string, { asin: string; plexGuid: string }>();
    for (const item of items) {
      if (item.asin && !itemByAsin.has(item.asin.toLowerCase())) itemByAsin.set(item.asin.toLowerCase(), { asin: item.asin, plexGuid: item.plexGuid });
    }

    for (const card of pending) {
      const cardEditions = editions.get(card.asin)!;
      // Merged editions first, then their works siblings
      const order = [...cardEditions, ...cardEditions.flatMap((asin) => siblings.get(asin) ?? [])];
      const hit = order.find((asin) => itemByAsin.has(asin.toLowerCase()));
      if (hit) {
        const item = itemByAsin.get(hit.toLowerCase())!;
        card.isAvailable = true;
        card.plexGuid = item.plexGuid;
        libraryItemByCard.set(card.asin, item);
      }
    }
  } catch (error) {
    logger.error('Owned check for merged editions failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return libraryItemByCard;
}

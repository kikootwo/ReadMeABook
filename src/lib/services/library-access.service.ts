/**
 * Component: Library access requests (a user asks for a book already in the library, #624)
 * Documentation: documentation/features/requester-tags.md
 *
 * While Audiobookshelf requester tags are on, a manual request for a book already in the library
 * (admins included: an ABS account can be tag-restricted whatever its type) becomes an access
 * request (`Request.accessRequest`) instead of being refused. It follows the user's approval rule;
 * approving it grants it (request-approval-access.ts): no search, no download.
 * `libraryHolding` is the one test of "this book is in the library" for the creator, the grant and
 * approval, so an access request can never fall through to a search because two places disagree.
 */

import { prisma } from '@/lib/db';
import { getConfigService } from '@/lib/services/config.service';
import { findPlexMatch, type AudiobookMatchInput } from '@/lib/utils/audiobook-matcher';
import { RMABLogger } from '@/lib/utils/logger';
import { RE_REQUESTABLE_STATUSES } from '@/lib/services/request-rerequest';
import { isRequesterTaggingOn } from '@/lib/services/audiobookshelf/requester-tags';
import { loadRequesterTagMap } from '@/lib/services/audiobookshelf/requester-tag-users';

const logger = RMABLogger.create('LibraryAccess');

/** The caller's access state for a book in the library (search results); none = nothing to offer. */
export type LibraryAccessState = 'request' | 'requested' | 'denied';

export type AccessRefusal = {
  success: false;
  reason: 'already_available' | 'access_unavailable';
  message: string;
};

export const ALREADY_AVAILABLE: AccessRefusal = {
  success: false,
  reason: 'already_available',
  message: 'This audiobook is already available in your library',
};

const ACCESS_UNAVAILABLE: AccessRefusal = {
  success: false,
  reason: 'access_unavailable',
  message: "This audiobook is already in the library, but your username can't be turned into a tag of its own, so access can't be requested here. Ask an admin for access.",
};

/**
 * Why a book counts as in the library: another live available request for it (a book owned through
 * its request row, #284/#325a), or a library item whose ASIN equals the requested one. `loose`: only
 * a looser library match (e.g. the ASIN appears inside an item id): in the library for main's
 * `already_available` answer, never for an access request or a grant.
 */
export type LibraryHolding = { via: 'request' } | { via: 'library'; plexGuid: string } | { via: 'loose' };

/** The request rows that hold a book: live, available, and not access requests (an access request never owns the book). */
export const HOLDING_REQUEST_WHERE = { type: 'audiobook', status: 'available', deletedAt: null, accessRequest: false } as const;

/**
 * The one "in the library" test (creator, grant, approval): a live `available` audiobook request
 * for the ASIN (any user, not an access request), else findPlexMatch. `availableRequest`: the
 * creator already looked that request up (true: found, false: none), so it is not read twice.
 */
export async function libraryHolding(book: AudiobookMatchInput, availableRequest?: boolean): Promise<LibraryHolding | null> {
  const viaRequest = availableRequest ?? (Boolean(book.asin) && (await prisma.request.count({
    where: { audiobook: { audibleAsin: book.asin }, ...HOLDING_REQUEST_WHERE },
  })) > 0);
  if (viaRequest) return { via: 'request' };
  const match = await findPlexMatch(book);
  if (!match) return null;
  const exact = Boolean(match.asin) && match.asin!.toLowerCase() === book.asin.toLowerCase();
  return exact ? { via: 'library', plexGuid: match.plexGuid } : { via: 'loose' };
}

/** True when the holding lets an access request be created or granted (an exact ASIN match, or a request row). */
export function grantable(holding: LibraryHolding | null): holding is Exclude<LibraryHolding, { via: 'loose' }> {
  return holding !== null && holding.via !== 'loose';
}

/** off: no access requests for this user (Plex, tagging off, unknown user); no_tag: the user's name gives no tag of its own */
async function accessBlock(userId: string): Promise<'off' | 'no_tag' | null> {
  if ((await getConfigService().get('system.backend_mode')) !== 'audiobookshelf') return 'off';
  if (!(await isRequesterTaggingOn())) return 'off';
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) return 'off';
  const map = await loadRequesterTagMap();
  return map.tagByUser.has(userId) ? null : 'no_tag';
}

/**
 * A manual request for a book already in the library: null = create an access request; otherwise
 * the refusal to return (the user already has the book, or access requests don't apply).
 */
export async function accessRequestRefusal(userId: string, asin: string): Promise<AccessRefusal | null> {
  const block = await accessBlock(userId);
  if (block === 'off') return ALREADY_AVAILABLE;
  const own = await prisma.request.findFirst({
    where: { userId, type: 'audiobook', status: 'available', deletedAt: null, audiobook: { audibleAsin: asin } },
    select: { id: true },
  });
  if (own) return ALREADY_AVAILABLE;
  return block === 'no_tag' ? ACCESS_UNAVAILABLE : null;
}

/**
 * Search results: the caller's access state per ASIN of the books found in the library. Empty when
 * access requests don't apply to the caller (no request read). Never throws (a failure offers nothing).
 */
export async function libraryAccessStates(userId: string, asins: string[]): Promise<Map<string, LibraryAccessState>> {
  const states = new Map<string, LibraryAccessState>();
  if (asins.length === 0) return states;
  try {
    if ((await accessBlock(userId)) !== null) return states;
    const own = await prisma.request.findMany({
      where: { userId, type: 'audiobook', deletedAt: null, audiobook: { audibleAsin: { in: asins } } },
      select: { status: true, accessRequest: true, audiobook: { select: { audibleAsin: true } } },
      orderBy: { createdAt: 'desc' },
    });
    const latest = new Map<string, (typeof own)[number]>();
    for (const r of own) if (r.audiobook.audibleAsin && !latest.has(r.audiobook.audibleAsin)) latest.set(r.audiobook.audibleAsin, r);
    for (const asin of asins) {
      const r = latest.get(asin);
      if (!r || RE_REQUESTABLE_STATUSES.includes(r.status)) states.set(asin, 'request');
      else if (r.accessRequest && r.status === 'awaiting_approval') states.set(asin, 'requested');
      else if (r.accessRequest && r.status === 'denied') states.set(asin, 'denied');
      // the user's own available request (they have the book) or any other request: nothing to offer
    }
  } catch (error) {
    logger.error(`Library access states not loaded: ${error instanceof Error ? error.message : String(error)}`);
    states.clear();
  }
  return states;
}

/** Sets `libraryAccess` on the results the caller can ask access for (absent otherwise). `results`: direct library matches only. */
export async function applyLibraryAccess(results: Array<{ asin: string }>, userId: string): Promise<void> {
  const states = await libraryAccessStates(userId, results.map((r) => r.asin));
  for (const result of results) {
    const state = states.get(result.asin);
    if (state) (result as { libraryAccess?: LibraryAccessState }).libraryAccess = state;
  }
}

/**
 * Component: Audiobook Search API Route
 * Documentation: documentation/integrations/audible.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAudibleService } from '@/lib/integrations/audible.service';
import { enrichAudiobooksWithMatches } from '@/lib/utils/audiobook-matcher';
import { deduplicateAndCollectGroups } from '@/lib/utils/deduplicate-audiobooks';
import { editionsByCard } from '@/lib/utils/collapsed-card-editions';
import { persistDedupGroups, collapseByExistingWorks } from '@/lib/services/works.service';
import { detachVetoedAsins } from '@/lib/services/works-heal';
import { getOptionalAuthUser } from '@/lib/middleware/auth';
import { RMABLogger } from '@/lib/utils/logger';
import { annotateWithIgnoreStatus } from '@/lib/utils/ignored-audiobooks';
import { LANGUAGE_DISPLAY_NAMES } from '@/lib/constants/language-config';
import { hasSearchFilters, overlongSearchFilters, readSearchFilters, SEARCH_FILTER_MAX_LENGTH } from '@/lib/utils/search-filters';

const logger = RMABLogger.create('API.Audiobooks.Search');

/**
 * GET /api/audiobooks/search?q=query&title=&author=&narrator=&page=1
 * Search for audiobooks on Audible. Needs keywords (q) or at least one title/author/narrator filter;
 * all four are trimmed (blank counts as absent), each filter at most SEARCH_FILTER_MAX_LENGTH characters.
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const query = (searchParams.get('q') || searchParams.get('query') || '').trim();
    const filters = readSearchFilters((name) => searchParams.get(name));
    const page = parseInt(searchParams.get('page') || '1', 10);

    if (!query && !hasSearchFilters(filters)) {
      return NextResponse.json(
        {
          error: 'ValidationError',
          message: 'A search query or a title, author or narrator filter is required',
        },
        { status: 400 }
      );
    }

    if (overlongSearchFilters(filters).length > 0) {
      return NextResponse.json(
        {
          error: 'ValidationError',
          message: `Title, author and narrator are each limited to ${SEARCH_FILTER_MAX_LENGTH} characters`,
        },
        { status: 400 }
      );
    }

    const audibleService = getAudibleService();
    const results = await audibleService.search(query, page, { filters });

    // Optional caller (session or API token): request details and ignore flags only for a checked account
    const userId = (await getOptionalAuthUser(request))?.id;

    // Two-pass dedup: local title/narrator/duration matching first, then collapse
    // any remaining duplicates that the works table already knows are the same book
    // (handles cases where source metadata diverges across paths or pages).
    await detachVetoedAsins(results.results); // wrongly linked volumes (#599)
    const { books: dedupedResults, groups } = deduplicateAndCollectGroups(results.results);

    if (groups.length > 0) {
      persistDedupGroups(groups).catch(() => {});
    }

    const collapsedResults = await collapseByExistingWorks(dedupedResults);

    // Enrich search results with availability and request status information
    const enrichedResults = await enrichAudiobooksWithMatches(collapsedResults, userId, editionsByCard(groups));

    // Annotate with per-user ignore status
    const annotatedResults = await annotateWithIgnoreStatus(enrichedResults, userId);

    return NextResponse.json({
      success: true,
      query: results.query,
      results: annotatedResults,
      totalResults: enrichedResults.length,
      page: results.page,
      hasMore: results.hasMore,
      // Only while the admin language filter is on: a page can then be empty with hasMore
      ...(results.languageFilter && {
        hiddenCount: results.languageFilter.hiddenCount,
        filterLanguage: LANGUAGE_DISPLAY_NAMES[results.languageFilter.language],
      }),
    });
  } catch (error) {
    logger.error('Failed to search audiobooks', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      {
        error: 'SearchError',
        message: 'Failed to search audiobooks',
      },
      { status: 500 }
    );
  }
}

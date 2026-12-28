/**
 * Component: Interactive Search API
 * Documentation: documentation/phase3/prowlarr.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { getProwlarrService } from '@/lib/integrations/prowlarr.service';
import { requestLanguageOptions, RELEASE_LANGUAGE_KEY } from '@/lib/utils/release-language-settings';
import { interactiveLanguageResults } from '@/lib/utils/release-language';
import { rankTorrents } from '@/lib/utils/ranking-algorithm';
import { groupIndexersByCategories, getGroupDescription } from '@/lib/utils/indexer-grouping';
import { addGroupSearch, logSearchSummary, newSearchStats, recordFailure, searchFailureSummary } from '@/lib/utils/indexer-search-failures';
import { getLanguageForRegion } from '@/lib/constants/language-config';
import type { AudibleRegion } from '@/lib/types/audible';
import { RMABLogger } from '@/lib/utils/logger';
import { denyWithoutInteractiveSearchAccess } from '@/lib/middleware/interactive-search-access';
import { stripProwlarrKeyFromResults } from '@/lib/services/download-selection-guard';
import { readJsonBody } from '@/lib/utils/request-body';
import { refuseAccessRequest } from '@/lib/services/access-request-guard';

const logger = RMABLogger.create('API.InteractiveSearch');
const MAX_RANKED_RESULTS = 100;

/**
 * POST /api/requests/[id]/interactive-search
 * Search for torrents and return results for user selection
 * Body (optional): { customTitle?: string }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    try {
      if (!req.user) {
        return NextResponse.json(
          { error: 'Unauthorized', message: 'User not authenticated' },
          { status: 401 }
        );
      }

      const { id } = await params;

      // Parse optional request body
      let customTitle: string | undefined;
      try {
        const bodyResult = await readJsonBody(req);
        if (!bodyResult.ok) return bodyResult.response;
        const body = bodyResult.data;
        customTitle = body.customTitle;
      } catch (e) {
        // No body or invalid JSON - that's okay, customTitle will be undefined
      }

      // A deleted request answers 404 for everyone
      const requestRecord = await prisma.request.findFirst({
        where: { id, deletedAt: null },
        include: {
          audiobook: true,
        },
      });

      if (!requestRecord) {
        return NextResponse.json(
          { error: 'NotFound', message: 'Request not found' },
          { status: 404 }
        );
      }

      // Check authorization
      if (requestRecord.userId !== req.user.id && req.user.role !== 'admin') {
        return NextResponse.json(
          { error: 'Forbidden', message: 'You do not have access to this request' },
          { status: 403 }
        );
      }

      // An access request (#624) is never searched, downloaded or imported, in any status, for any role
      const accessRefusal = await refuseAccessRequest(id);
      if (accessRefusal) return accessRefusal;

      // Check if request is awaiting approval (admins can still search to override the user's selection)
      if (requestRecord.status === 'awaiting_approval' && req.user.role !== 'admin') {
        return NextResponse.json(
          { error: 'AwaitingApproval', message: 'This request is awaiting admin approval. You cannot search for torrents until it is approved.' },
          { status: 403 }
        );
      }

      // A denied request stays denied: only an admin can search releases for it
      if (requestRecord.status === 'denied' && req.user.role !== 'admin') {
        return NextResponse.json(
          { error: 'RequestDenied', message: 'This request was denied by an admin. You cannot search for releases for it.' },
          { status: 403 }
        );
      }

      // Check interactive search access permission
      const accessDenied = await denyWithoutInteractiveSearchAccess(req.user.id);
      if (accessDenied) return accessDenied;

      // Get enabled indexers from configuration
      const { getConfigService } = await import('@/lib/services/config.service');
      const configService = getConfigService();
      const indexersConfigStr = await configService.get('prowlarr_indexers');

      if (!indexersConfigStr) {
        return NextResponse.json(
          { error: 'ConfigError', message: 'No indexers configured. Please configure indexers in settings.' },
          { status: 400 }
        );
      }

      const indexersConfig = JSON.parse(indexersConfigStr);

      if (indexersConfig.length === 0) {
        return NextResponse.json(
          { error: 'ConfigError', message: 'No indexers enabled. Please enable at least one indexer in settings.' },
          { status: 400 }
        );
      }

      // Build indexer priorities map (indexerId -> priority 1-25, default 10)
      const indexerPriorities = new Map<number, number>(
        indexersConfig.map((indexer: any) => [indexer.id, indexer.priority ?? 10])
      );

      // Get flag configurations
      const flagConfigStr = await configService.get('indexer_flag_config');
      const flagConfigs = flagConfigStr ? JSON.parse(flagConfigStr) : [];

      // Group indexers by their category configuration
      const { groups, skippedIndexers } = groupIndexersByCategories(indexersConfig);

      if (skippedIndexers.length > 0) {
        const skippedNames = skippedIndexers.map(idx => idx.name).join(', ');
        logger.info(`Skipping ${skippedIndexers.length} indexer(s) with no audiobook categories: ${skippedNames}`);
      }

      // Use custom title if provided, then custom search terms, then audiobook's title
      const searchTitle = customTitle || requestRecord.customSearchTerms || requestRecord.audiobook.title;
      const searchAuthor = requestRecord.audiobook.author;

      logger.info(`Searching ${indexersConfig.length - skippedIndexers.length} enabled indexers in ${groups.length} group${groups.length > 1 ? 's' : ''}`, { searchTitle });
      if (customTitle) {
        logger.debug('Using custom search title', { customTitle, originalTitle: requestRecord.audiobook.title });
      }

      // Log each group for transparency
      groups.forEach((group, index) => {
        logger.debug(`Group ${index + 1}: ${getGroupDescription(group)}`);
      });

      // Search Prowlarr for each group and combine results
      const prowlarr = await getProwlarrService();
      const allResults = [];
      const searchStats = newSearchStats(); // failed searches are reported, not taken for "nothing found" (#522)

      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        logger.debug(`Searching group ${i + 1}/${groups.length}: ${getGroupDescription(group)}`);
        const groupStats = newSearchStats();

        try {
          const groupResults = await prowlarr.searchWithVariations(searchTitle, searchAuthor, {
            categories: group.categories,
            indexerIds: group.indexerIds,
          }, { exactTitle: Boolean(customTitle || requestRecord.customSearchTerms) }, groupStats); // custom terms: sent as given (#316)

          logger.debug(`Group ${i + 1} returned ${groupResults.length} results`);
          allResults.push(...groupResults);
        } catch (error) {
          logger.error(`Group ${i + 1} search failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
          recordFailure(groupStats, '(whole group)', error);
          // Continue with other groups even if one fails
        }
        addGroupSearch(searchStats, groupStats, getGroupDescription(group), logger);
      }
      logSearchSummary(logger, searchStats);
      const searchFailures = searchFailureSummary(searchStats);

      const results = allResults;
      logger.info(`Found ${results.length} total results from ${groups.length} group${groups.length > 1 ? 's' : ''}`, { requestId: id });

      if (results.length === 0) {
        return NextResponse.json({
          success: true,
          searchFailures,
          results: [],
          truncated: false,
          rawCount: 0,
          message: 'No torrents/nzbs found',
        });
      }

      // Fetch runtime from Audnexus if ASIN available (for size-based scoring)
      let durationMinutes: number | undefined;
      if (requestRecord.audiobook.audibleAsin) {
        try {
          const { getAudibleService } = await import('@/lib/integrations/audible.service');
          const audibleService = getAudibleService();
          const runtime = await audibleService.getRuntime(requestRecord.audiobook.audibleAsin);
          if (runtime) {
            durationMinutes = runtime;
            logger.info(`Fetched runtime: ${runtime} minutes for ASIN ${requestRecord.audiobook.audibleAsin}`);
          } else {
            logger.debug(`No runtime found for ASIN ${requestRecord.audiobook.audibleAsin}`);
          }
        } catch (error) {
          logger.debug(`Failed to fetch runtime for ASIN ${requestRecord.audiobook.audibleAsin}: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
      }

      // Get language-specific stop words for ranking
      const region = await configService.getAudibleRegion() as AudibleRegion;
      const langConfig = getLanguageForRegion(region);

      // Rank torrents using the ranking algorithm with indexer priorities and flag configs
      // Use searchTitle for ranking so custom search terms and search bar overrides are respected
      // requireAuthor: false - interactive mode, show all results for user decision
      const rankedResults = rankTorrents(results, {
        title: searchTitle,
        author: requestRecord.audiobook.author,
        durationMinutes,
      }, {
        indexerPriorities,
        flagConfigs,
        requireAuthor: false,  // Interactive mode - let user decide
        stopWords: langConfig.stopWords,
        characterReplacements: langConfig.characterReplacements,
      });

      // No threshold filtering for interactive search - show all results
      // User can see scores and make their own decision
      logger.debug(`Ranked ${rankedResults.length} results (no threshold filter - user decides)`);

      const truncated = rankedResults.length > MAX_RANKED_RESULTS;
      const options = requestLanguageOptions(await configService.get(RELEASE_LANGUAGE_KEY), requestRecord.preferredLanguage);
      const resultsWithRank = interactiveLanguageResults(
        rankedResults, options, langConfig.code, { ...requestRecord.audiobook, searchTitle }, MAX_RANKED_RESULTS,
      );
      if (truncated) {
        logger.info(`Interactive search truncated after ranking: returning top ${MAX_RANKED_RESULTS} of ${rankedResults.length} ranked results`, {
          rawCount: results.length,
        });
      }

      // Log top 3 results with detailed score breakdown for debugging
      const top3 = resultsWithRank.slice(0, 3);
      if (top3.length > 0) {
        logger.debug('==================== RANKING DEBUG ====================');
        logger.debug('Search parameters', { searchTitle, rankingTitle: searchTitle, audiobookTitle: requestRecord.audiobook.title, requestedAuthor: requestRecord.audiobook.author });
        logger.debug(`Top ${top3.length} results (out of ${rankedResults.length} total)`);
        logger.debug('--------------------------------------------------------');
        top3.forEach((result, index) => {
          const sizeMB = (result.size / (1024 * 1024)).toFixed(1);
          const mbPerMin = durationMinutes ? ((result.size / (1024 * 1024)) / durationMinutes).toFixed(2) : 'N/A';

          logger.debug(`${index + 1}. "${result.title}"`, {
            indexer: result.indexer,
            indexerId: result.indexerId,
            baseScore: `${result.score.toFixed(1)}/100`,
            matchScore: `${result.breakdown.matchScore.toFixed(1)}/60`,
            formatScore: `${result.breakdown.formatScore.toFixed(1)}/10 (${result.format || 'unknown'})`,
            sizeScore: durationMinutes
              ? `${result.breakdown.sizeScore.toFixed(1)}/15 (${sizeMB} MB, ${mbPerMin} MB/min)`
              : 'N/A (no runtime)',
            seederScore: `${result.breakdown.seederScore.toFixed(1)}/15 (${result.seeders !== undefined ? result.seeders + ' seeders' : 'N/A for Usenet'})`,
            bonusPoints: `+${result.bonusPoints.toFixed(1)}`,
            bonusModifiers: result.bonusModifiers.map(mod => `${mod.reason}: +${mod.points.toFixed(1)}`),
            finalScore: result.finalScore.toFixed(1),
            notes: result.breakdown.notes,
          });
        });
        logger.debug('========================================================');
      }

      return NextResponse.json({
        success: true,
        searchFailures,
        results: await stripProwlarrKeyFromResults(resultsWithRank),
        truncated,
        rawCount: results.length,
        message: resultsWithRank.length > 0
          ? `Found ${resultsWithRank.length} results`
          : 'No results found',
      });
    } catch (error) {
      logger.error('Failed to perform interactive search', { error: error instanceof Error ? error.message : String(error) });
      return NextResponse.json(
        {
          error: 'SearchError',
          message: error instanceof Error ? error.message : 'Failed to search for torrents',
        },
        { status: 500 }
      );
    }
  });
}

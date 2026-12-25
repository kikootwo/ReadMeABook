/**
 * Component: Series Pack Search API
 * Documentation: documentation/features/series-pack-download.md
 *
 * Interactive indexer search for multi-book series packs on Prowlarr/Newznab.
 * Mirrors POST /api/audiobooks/search-torrents permissions and key-stripping,
 * but queries for series packs and scores with rankSeriesPacks().
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { denyWithoutInteractiveSearchAccess } from '@/lib/middleware/interactive-search-access';
import { getProwlarrService } from '@/lib/integrations/prowlarr.service';
import { groupIndexersByCategories, getGroupDescription } from '@/lib/utils/indexer-grouping';
import {
  addGroupSearch,
  logSearchSummary,
  newSearchStats,
  recordFailure,
  searchFailureSummary,
} from '@/lib/utils/indexer-search-failures';
import { rankSeriesPacks } from '@/lib/utils/series-pack-ranking';
import { stripProwlarrKeyFromResults } from '@/lib/services/download-selection-guard';
import { readJsonBody } from '@/lib/utils/request-body';
import { boundedArray, errorForLog, zodIssueDetails } from '@/lib/utils/zod-validation';
import { RMABLogger } from '@/lib/utils/logger';
import type { TorrentResult } from '@/lib/utils/ranking-algorithm';

const logger = RMABLogger.create('API.SeriesPackSearch');
const MAX_RESULTS = 100;

const SearchPacksSchema = z.object({
  seriesTitle: z.string().trim().min(1).max(200),
  author: z.string().trim().max(200).optional().default(''),
  customQuery: z.string().trim().max(200).optional(),
  bookCount: z.number().int().min(1).max(200).optional(),
  totalDurationMinutes: z.number().min(0).max(500000).optional(),
  requestedParts: boundedArray(z.number().min(0).max(999), 100).optional(),
});

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ asin: string }> }
) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    try {
      if (!req.user) {
        return NextResponse.json(
          { error: 'Unauthorized', message: 'User not authenticated' },
          { status: 401 }
        );
      }

      const accessDenied = await denyWithoutInteractiveSearchAccess(req.user.id);
      if (accessDenied) return accessDenied;

      const { asin: rawSeriesAsin } = await context.params;
      if (!rawSeriesAsin || !/^[A-Z0-9]{10}$/i.test(rawSeriesAsin)) {
        return NextResponse.json(
          { error: 'ValidationError', message: 'Valid series ASIN is required' },
          { status: 400 }
        );
      }
      const seriesAsin = rawSeriesAsin.toUpperCase();

      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) return bodyResult.response;

      const parsed = SearchPacksSchema.safeParse(bodyResult.data);
      if (!parsed.success) {
        return NextResponse.json(
          {
            error: 'ValidationError',
            message: 'Invalid series pack search parameters',
            details: zodIssueDetails(parsed.error),
          },
          { status: 400 }
        );
      }

      const {
        seriesTitle,
        author,
        customQuery,
        bookCount,
        totalDurationMinutes,
        requestedParts,
      } = parsed.data;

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
      if (!Array.isArray(indexersConfig) || indexersConfig.length === 0) {
        return NextResponse.json(
          { error: 'ConfigError', message: 'No indexers enabled. Please enable at least one indexer in settings.' },
          { status: 400 }
        );
      }

      const indexerPriorities = new Map<number, number>(
        indexersConfig.map((idx: { id: number; priority?: number }) => [idx.id, idx.priority ?? 10])
      );

      const flagConfigStr = await configService.get('indexer_flag_config');
      const flagConfigs = flagConfigStr ? JSON.parse(flagConfigStr) : [];

      const { groups } = groupIndexersByCategories(indexersConfig);
      if (groups.length === 0) {
        return NextResponse.json(
          { error: 'ConfigError', message: 'No enabled indexers have audiobook categories configured.' },
          { status: 400 }
        );
      }

      const queries = customQuery
        ? [customQuery]
        : Array.from(
            new Set(
              [
                author ? `${seriesTitle} ${author}`.trim() : seriesTitle,
                `${seriesTitle} complete`,
                seriesTitle,
              ].filter(Boolean)
            )
          );

      logger.info(`Searching series packs for "${seriesTitle}" (${seriesAsin}) with ${queries.length} query variation(s)`);

      const prowlarr = await getProwlarrService();
      const seen = new Set<string>();
      const allResults: TorrentResult[] = [];
      const searchStats = newSearchStats();

      for (const group of groups) {
        const groupStats = newSearchStats();
        for (const query of queries) {
          try {
            const results = await prowlarr.search(query, {
              categories: group.categories,
              indexerIds: group.indexerIds,
            });
            groupStats.queriesSent++;
            for (const item of results) {
              const key = `${item.indexerId ?? item.indexer}|${item.guid || item.downloadUrl || item.title}`;
              if (!seen.has(key)) {
                seen.add(key);
                allResults.push(item);
              }
            }
          } catch (error) {
            recordFailure(groupStats, query, error);
          }
        }
        addGroupSearch(searchStats, groupStats, getGroupDescription(group), logger);
      }
      logSearchSummary(logger, searchStats);
      const searchFailures = searchFailureSummary(searchStats);

      const ranked = rankSeriesPacks(
        allResults,
        {
          seriesTitle,
          author,
          bookCount,
          totalDurationMinutes,
          requestedParts,
        },
        {
          indexerPriorities,
          flagConfigs,
        }
      ).slice(0, MAX_RESULTS);

      const safeResults = await stripProwlarrKeyFromResults(ranked);

      return NextResponse.json({
        seriesAsin,
        queries,
        totalFound: allResults.length,
        results: safeResults,
        ...(searchFailures && { searchFailures }),
      });
    } catch (error) {
      logger.error(`Series pack search failed: ${errorForLog(error)}`);
      return NextResponse.json(
        { error: 'SearchFailed', message: 'Failed to search indexers for series packs' },
        { status: 500 }
      );
    }
  });
}

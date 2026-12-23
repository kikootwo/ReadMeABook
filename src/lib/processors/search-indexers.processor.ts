/**
 * Component: Search Indexers Job Processor
 * Documentation: documentation/phase3/README.md
 */

import { SearchIndexersPayload, getJobQueueService } from '../services/job-queue.service';
import { prisma } from '../db';
import { getProwlarrService } from '../integrations/prowlarr.service';
import { getRankingAlgorithm, AUTO_SEARCH_MIN_MB_PER_MINUTE } from '../utils/ranking-algorithm';
import { drmReleaseMarker } from '../utils/drm-release';
import { groupIndexersByCategories, getGroupDescription } from '../utils/indexer-grouping';
import { RMABLogger } from '../utils/logger';
import { getLanguageForRegion } from '../constants/language-config';
import { filterBlockedResults } from '../utils/filter-blocked-results';
import { addGroupSearch, logSearchSummary, newSearchStats, noResultsMessage, recordFailure, type SearchStats } from '../utils/indexer-search-failures';
import { markRequestFailedUnlessStopped, updateRequestUnlessStopped } from '../utils/request-stop-guard';
import { isLastAttempt, notifyChainEndedFailed, notifyRequestError, type BullAttempt } from './client-failure';
import { SEARCH_JOB_REFUSED_STATUSES } from '../constants/request-statuses';
import type { AudibleRegion } from '../types/audible';

const MAX_RANKED_RESULTS = 100;
/** Every status write of this job (claim and later) refuses a download, a pick, approval-waiting or denied (#591) */
const KEEP_PICK = { notIn: SEARCH_JOB_REFUSED_STATUSES };

/**
 * A search for the next release after a download-client failure (#332) that found nothing
 * usable ends the request `failed` with one notification, unless an indexer search failed
 * (#522: then `awaiting_search` as usual). `reason` has no "Will retry" suffix: nothing retries.
 * Returns the job result, or null to carry on.
 */
async function failChainIfNothingLeft(
  payload: SearchIndexersPayload,
  reason: string,
  searchStats: SearchStats,
  logger: ReturnType<typeof RMABLogger.forJob>
): Promise<{ success: boolean; message: string; requestId: string } | null> {
  if (!payload.clientFailures || searchStats.queriesFailed > 0) return null;
  const { requestId } = payload;
  const message = `Download failed; no other release found: ${reason}`;
  if (!(await markRequestFailedUnlessStopped(requestId, message, KEEP_PICK))) return keptResult(requestId, 'not re-queued', logger);
  logger.warn(`${message} (request ${requestId})`);
  await notifyRequestError(requestId, message, logger);
  return { success: false, message, requestId };
}

/** After a guarded write found no row: the request's status, or null when cancelled, deleted or gone (#591) */
async function movedOnStatus(requestId: string): Promise<string | null> {
  const row = await prisma.request.findUnique({ where: { id: requestId }, select: { status: true, deletedAt: true } });
  return !row || row.deletedAt || row.status === 'cancelled' ? null : row.status;
}

/** Job result when a KEEP_PICK write found the request cancelled, deleted or picked during the search */
async function keptResult(requestId: string, outcome: string, logger: ReturnType<typeof RMABLogger.forJob>) {
  const status = await movedOnStatus(requestId);
  const message = `Request ${status ? `moved to ${status}` : 'cancelled or deleted'} during the search, ${outcome}`;
  logger.info(`${message} (request ${requestId})`);
  return { success: true, message, requestId };
}

/**
 * Process search indexers job
 * Searches configured indexers for audiobook torrents
 */
export async function processSearchIndexers(payload: SearchIndexersPayload, attempt?: BullAttempt): Promise<any> {
  const { requestId, audiobook, jobId } = payload;

  const logger = RMABLogger.forJob(jobId, 'SearchIndexers');

  logger.info(`Processing request ${requestId} for "${audiobook.title}"`);

  try {
    // Update request status to searching, unless cancelled, deleted, waiting for approval, denied or past
    // searching: a search queued before an Interactive Search pick adds no second download (#591)
    if (!(await updateRequestUnlessStopped(
      requestId, { status: 'searching', searchAttempts: { increment: 1 } }, KEEP_PICK
    ))) {
      const status = await movedOnStatus(requestId);
      if (status) {
        logger.info(`Request ${requestId} is ${status}, skipping search`);
        return { success: true, message: `Request is ${status}, search skipped`, requestId };
      }
      logger.info(`Request ${requestId} is cancelled or deleted, skipping search`);
      return { success: true, message: 'Request cancelled or deleted, search skipped', requestId };
    }

    // Check for custom search terms override; the catalog series position feeds the volume check (#330)
    const requestRecord = await prisma.request.findUnique({
      where: { id: requestId },
      select: { customSearchTerms: true, audiobook: { select: { series: true, seriesPart: true } } },
    });
    const series = requestRecord?.audiobook?.series ?? undefined;
    const seriesPart = requestRecord?.audiobook?.seriesPart ?? undefined;
    const effectiveSearchTitle = requestRecord?.customSearchTerms || audiobook.title;

    // Get enabled indexers from configuration
    const { getConfigService } = await import('../services/config.service');
    const configService = getConfigService();
    const indexersConfigStr = await configService.get('prowlarr_indexers');

    if (!indexersConfigStr) {
      throw new Error('No indexers configured. Please configure indexers in settings.');
    }

    const indexersConfig = JSON.parse(indexersConfigStr);

    if (indexersConfig.length === 0) {
      throw new Error('No indexers enabled. Please enable at least one indexer in settings.');
    }

    // Build indexer priorities map (indexerId -> priority 1-25, default 10)
    const indexerPriorities = new Map<number, number>(
      indexersConfig.map((indexer: any) => [indexer.id, indexer.priority ?? 10])
    );

    // Get flag configurations
    const flagConfigStr = await configService.get('indexer_flag_config');
    const flagConfigs = flagConfigStr ? JSON.parse(flagConfigStr) : [];

    // Group indexers by their category configuration
    // This minimizes API calls while ensuring each indexer only searches its configured categories
    const { groups, skippedIndexers } = groupIndexersByCategories(indexersConfig);

    if (skippedIndexers.length > 0) {
      const skippedNames = skippedIndexers.map(idx => idx.name).join(', ');
      logger.info(`Skipping ${skippedIndexers.length} indexer(s) with no audiobook categories: ${skippedNames}`);
    }

    logger.info(`Searching ${indexersConfig.length - skippedIndexers.length} enabled indexers in ${groups.length} group${groups.length > 1 ? 's' : ''}`);

    // Log each group for transparency
    groups.forEach((group, index) => {
      logger.info(`Group ${index + 1}: ${getGroupDescription(group)}`);
    });

    // Get Prowlarr service
    const prowlarr = await getProwlarrService();

    if (requestRecord?.customSearchTerms) {
      logger.info(`Searching with custom terms: "${effectiveSearchTitle}" (original: "${audiobook.title}") by "${audiobook.author}"`);
    } else {
      logger.info(`Searching for: "${audiobook.title}" by "${audiobook.author}"`);
    }

    // Search Prowlarr for each group and combine results
    const allResults = [];
    const searchStats = newSearchStats(); // failed searches are reported, not taken for "nothing found" (#522)

    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      logger.info(`Searching group ${i + 1}/${groups.length}: ${getGroupDescription(group)}`);
      const groupStats = newSearchStats();

      try {
        const groupResults = await prowlarr.searchWithVariations(effectiveSearchTitle, audiobook.author, {
          categories: group.categories,
          indexerIds: group.indexerIds,
          minSeeders: 1, // Only torrents with at least 1 seeder
        }, { exactTitle: Boolean(requestRecord?.customSearchTerms) }, groupStats); // custom terms: sent as given (#316)

        logger.info(`Group ${i + 1} returned ${groupResults.length} results`);
        allResults.push(...groupResults);
      } catch (error) {
        logger.error(`Group ${i + 1} search failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        recordFailure(groupStats, '(whole group)', error);
        // Continue with other groups even if one fails
      }
      addGroupSearch(searchStats, groupStats, getGroupDescription(group), logger);
    }
    logSearchSummary(logger, searchStats);

    const preBlocklistCount = allResults.length;
    const { kept: searchResults, blockedCount } = await filterBlockedResults(requestId, allResults);
    if (blockedCount > 0) {
      logger.debug(`Filtered out ${blockedCount} blocklisted release(s) before ranking`);
    }
    logger.info(`Found ${searchResults.length} total results from ${groups.length} group${groups.length > 1 ? 's' : ''}${blockedCount > 0 ? ` (${blockedCount} blocked)` : ''}`);

    if (searchResults.length === 0) {
      // No usable results — either Prowlarr returned nothing, or the blocklist
      // removed everything it returned. Surface a blocklist-specific message in
      // the latter case so admins know to unblock (or accept it as terminal).
      const allBlocked = blockedCount > 0 && preBlocklistCount > 0;
      const errorMessage = allBlocked
        ? `No usable releases — ${preBlocklistCount} candidates tried, all blocked`
        : noResultsMessage('No torrents/nzbs found', searchStats);

      const ended = await failChainIfNothingLeft(payload, allBlocked ? errorMessage : 'No torrents/nzbs found', searchStats, logger);
      if (ended) return ended;

      logger.warn(`${errorMessage} for request ${requestId}, marking as awaiting_search`);

      // Unless a cancel, delete or pick landed during the search: re-queueing it would
      // let the scheduled re-search jobs download the book anyway
      if (!(await updateRequestUnlessStopped(requestId, { status: 'awaiting_search', errorMessage, lastSearchAt: new Date() }, KEEP_PICK))) {
        return keptResult(requestId, 'not re-queued', logger);
      }

      return {
        success: false,
        message: allBlocked ? errorMessage : 'No torrents/nzbs found, queued for re-search',
        requestId,
      };
    }

    // Fetch runtime (size scoring/filtering) and subtitle (title matching) from Audnexus if ASIN available
    let durationMinutes: number | undefined;
    let subtitle: string | null = null;
    if (audiobook.asin) {
      const { getAudibleService } = await import('../integrations/audible.service');
      const audibleService = getAudibleService();
      const details = await audibleService.getRankingDetails(audiobook.asin);
      const runtime = details.runtime;
      subtitle = details.subtitle;
      if (runtime) {
        durationMinutes = runtime;
        logger.info(`Fetched runtime: ${runtime} minutes for ASIN ${audiobook.asin}`);
      } else {
        logger.debug(`No runtime found for ASIN ${audiobook.asin}`);
      }
    }

    // Log filter info
    const sizeMBThreshold = 20;
    const preFilterCount = searchResults.length;
    const belowThreshold = searchResults.filter(r => (r.size / (1024 * 1024)) < sizeMBThreshold);
    if (belowThreshold.length > 0) {
      logger.info(`Will filter ${belowThreshold.length} results < ${sizeMBThreshold} MB (likely ebooks)`);
    }

    // Get ranking algorithm and language-specific stop words
    const ranker = getRankingAlgorithm();
    const region = await configService.getAudibleRegion() as AudibleRegion;
    const langConfig = getLanguageForRegion(region);

    // Rank results with indexer priorities and flag configs
    // Note: rankTorrents filters out results < 20 MB internally, and here also results under
    // the MB-per-minute floor when the runtime is known (one file of a multi-file post, #311)
    // Use effectiveSearchTitle so custom search terms are respected for ranking
    // requireAuthor: true (default) - strict filtering for automatic selection
    // series/seriesPart: automatic only, a release naming another book of the series is rejected (#330)
    if (seriesPart) {
      logger.info(`Series position: ${series ? `"${series}" ` : ''}#${seriesPart}, releases naming another book are skipped`);
    }
    // rejectDrm: automatic only, a release marked as Audible DRM can't be played (#518)
    let drmRejected = 0;
    for (const result of searchResults) {
      const marker = drmReleaseMarker(result.title);
      if (marker) {
        drmRejected++;
        logger.info(`Skipping "${result.title}" (${result.indexer}): Audible DRM release (${marker}), can't be played`);
      }
    }
    const rankedResults = ranker.rankTorrents(searchResults, {
      title: effectiveSearchTitle,
      subtitle,
      author: audiobook.author,
      durationMinutes,
      series,
      seriesPart,
    }, {
      indexerPriorities,
      flagConfigs,
      requireAuthor: true,  // Automatic mode - prevent wrong authors
      stopWords: langConfig.stopWords,
      characterReplacements: langConfig.characterReplacements,
      minMBPerMinute: AUTO_SEARCH_MIN_MB_PER_MINUTE,  // Automatic only; interactive lists everything
      rejectDrm: true,  // Automatic only; interactive lists everything
    });

    // Log size filter results (the floor applies only when the runtime is known); DRM rejects are logged above
    const sizeFilteredCount = preFilterCount - drmRejected - rankedResults.length;
    if (sizeFilteredCount > 0) {
      const floorNote = durationMinutes ? ` or < ${AUTO_SEARCH_MIN_MB_PER_MINUTE} MB/min` : '';
      logger.info(`Filtered out ${sizeFilteredCount} results < ${sizeMBThreshold} MB${floorNote}`);
    }

    // Dual threshold filtering:
    // 1. Base score must be >= 50 (quality minimum)
    // 2. Final score must be >= 50 (not disqualified by negative bonuses)
    const qualifyingResults = rankedResults.filter(result =>
      result.score >= 50 && result.finalScore >= 50
    );
    const resultsTruncated = qualifyingResults.length > MAX_RANKED_RESULTS;
    const filteredResults = qualifyingResults.slice(0, MAX_RANKED_RESULTS);

    const disqualifiedByNegativeBonus = rankedResults.filter(result =>
      result.score >= 50 && result.finalScore < 50
    ).length;

    logger.info(`Ranked ${rankedResults.length} results, ${qualifyingResults.length} above threshold (50/100 base + final)`);
    if (resultsTruncated) {
      logger.info(`Limited automatic search to the top ${MAX_RANKED_RESULTS} of ${qualifyingResults.length} qualifying results after ranking`);
    }
    if (disqualifiedByNegativeBonus > 0) {
      logger.info(`${disqualifiedByNegativeBonus} torrents disqualified by negative flag bonuses`);
    }

    if (filteredResults.length === 0) {
      const noMatchMessage = noResultsMessage('No quality matches found', searchStats);
      const ended = await failChainIfNothingLeft(payload, 'No quality matches found', searchStats, logger);
      if (ended) return ended;

      // No quality results found - queue for re-search instead of failing
      logger.warn(`No quality matches found for request ${requestId} (all below 50/100), marking as awaiting_search`);

      if (!(await updateRequestUnlessStopped(requestId, {
        status: 'awaiting_search',
        errorMessage: noMatchMessage,
        lastSearchAt: new Date(),
      }, KEEP_PICK))) {
        return keptResult(requestId, 'not re-queued', logger);
      }

      return {
        success: false,
        message: 'No quality matches found, queued for re-search',
        requestId,
      };
    }

    // Select best result
    const bestResult = filteredResults[0];

    // Log top 3 results with detailed breakdown
    const top3 = filteredResults.slice(0, 3);
    logger.info(`==================== RANKING DEBUG ====================`);
    logger.info(`Ranking Title: "${effectiveSearchTitle}"${effectiveSearchTitle !== audiobook.title ? ` (audiobook: "${audiobook.title}")` : ''}`);
    logger.info(`Requested Author: "${audiobook.author}"`);
    logger.info(`Top ${top3.length} results (out of ${filteredResults.length} above threshold):`);
    logger.info(`--------------------------------------------------------`);
    for (let i = 0; i < top3.length; i++) {
      const result = top3[i];
      const sizeMB = (result.size / (1024 * 1024)).toFixed(1);
      const mbPerMin = durationMinutes ? ((result.size / (1024 * 1024)) / durationMinutes).toFixed(2) : 'N/A';

      logger.info(`${i + 1}. "${result.title}"`);
      logger.info(`   Indexer: ${result.indexer}${result.indexerId ? ` (ID: ${result.indexerId})` : ''}`);
      logger.info(``);
      logger.info(`   Base Score: ${result.score.toFixed(1)}/100`);
      logger.info(`   - Title/Author Match: ${result.breakdown.matchScore.toFixed(1)}/60`);
      logger.info(`   - Format Quality: ${result.breakdown.formatScore.toFixed(1)}/10 (${result.format || 'unknown'})`);
      logger.info(`   - Size Quality: ${durationMinutes ? `${result.breakdown.sizeScore.toFixed(1)}/15 (${sizeMB} MB, ${mbPerMin} MB/min, ${durationMinutes} min runtime)` : 'N/A (no runtime data)'}`);
      logger.info(`   - Seeder Count: ${result.breakdown.seederScore.toFixed(1)}/15 (${result.seeders !== undefined ? result.seeders + ' seeders' : 'N/A for Usenet'})`);
      logger.info(``);
      logger.info(`   Bonus Points: +${result.bonusPoints.toFixed(1)}`);
      if (result.bonusModifiers.length > 0) {
        for (const mod of result.bonusModifiers) {
          logger.info(`   - ${mod.reason}: +${mod.points.toFixed(1)}`);
        }
      }
      logger.info(``);
      logger.info(`   Final Score: ${result.finalScore.toFixed(1)}`);
      if (result.breakdown.notes.length > 0) {
        logger.info(`   Notes: ${result.breakdown.notes.join(', ')}`);
      }
      if (i < top3.length - 1) {
        logger.info(`--------------------------------------------------------`);
      }
    }
    logger.info(`========================================================`);
    logger.info(`Selected best result: ${bestResult.title} (final score: ${bestResult.finalScore.toFixed(1)})`);

    // An Interactive Search pick (`downloading`, or `awaiting_approval`) or a cancel during
    // the search wins over this job's pick (#591); a route's `pending` reset does not
    if (!(await updateRequestUnlessStopped(requestId, {}, KEEP_PICK))) {
      return keptResult(requestId, 'no download queued', logger);
    }

    // Trigger download job with best result
    const jobQueue = getJobQueueService();
    await jobQueue.addDownloadJob(requestId, {
      id: audiobook.id,
      title: audiobook.title,
      author: audiobook.author,
    }, bestResult, filteredResults.slice(1), { clientFailures: payload.clientFailures ?? 0 }); // automatic grab (#332)

    return {
      success: true,
      message: `Found ${filteredResults.length} quality matches, selected best torrent`,
      requestId,
      resultsCount: filteredResults.length,
      selectedTorrent: {
        title: bestResult.title,
        score: bestResult.score,
        seeders: bestResult.seeders || 0,
        format: bestResult.format,
      },
    };
  } catch (error) {
    logger.error(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);

    // Mark failed, unless a cancel, delete or pick landed meanwhile (#591)
    const marked = await markRequestFailedUnlessStopped(
      requestId,
      error instanceof Error ? error.message : 'Unknown error during search',
      KEEP_PICK
    );
    // The search for the next release (#332) ends its chain here once no retry follows
    if (marked && isLastAttempt(attempt)) {
      await notifyChainEndedFailed(payload.clientFailures, requestId, 'Download failed: the search for another release did not finish', logger);
    }

    throw error;
  }
}

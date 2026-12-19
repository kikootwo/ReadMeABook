/**
 * Component: BookDate Recommendation Batch Generator
 * Documentation: documentation/features/bookdate.md
 *
 * Shared AI prompt -> Audnexus match -> library/swipe/request filtering pipeline
 * used by GET /api/bookdate/recommendations and POST /api/bookdate/generate.
 */

import { prisma } from '@/lib/db';
import {
  buildAIPrompt,
  callAI,
  matchToAudnexus,
  isInLibrary,
  isAlreadyRequested,
  isAlreadySwiped,
} from '@/lib/bookdate/helpers';
import type { RMABLogger } from '@/lib/utils/logger';

export type GenerateRecommendationsResult =
  | { ok: true; matchedCount: number }
  | { ok: false; status: 400 | 404; error: string };

/**
 * Generate, filter, and persist up to 10 new BookDate recommendations for `userId`.
 * Preloads `plexLibrary` title/author rows once for the batch and deduplicates ASINs
 * within the batch.
 */
export async function generateUserRecommendations(
  userId: string,
  logger: RMABLogger
): Promise<GenerateRecommendationsResult> {
  const config = await prisma.bookDateConfig.findFirst();

  if (!config || !config.isVerified || !config.isEnabled) {
    return {
      ok: false,
      status: 400,
      error: 'BookDate is not configured or has been disabled. Please contact your administrator.',
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      bookDateLibraryScope: true,
      bookDateCustomPrompt: true,
    },
  });

  if (!user) {
    return {
      ok: false,
      status: 404,
      error: 'User not found',
    };
  }

  const userPreferences = {
    libraryScope: user.bookDateLibraryScope || 'full',
    customPrompt: user.bookDateCustomPrompt || null,
  };

  const prompt = await buildAIPrompt(userId, userPreferences);
  const aiResponse = await callAI(config.provider, config.model, config.apiKey, prompt, config.baseUrl);

  if (!aiResponse.recommendations || !Array.isArray(aiResponse.recommendations)) {
    throw new Error('Invalid AI response format: missing recommendations array');
  }

  logger.debug('AI returned recommendations', { count: aiResponse.recommendations.length });

  const titleAuthorRows = (await prisma.plexLibrary.findMany({
    select: { title: true, author: true },
  })) ?? [];

  const batchId = `batch_${Date.now()}`;
  const matched: Array<{
    userId: string;
    batchId: string;
    title: string;
    author: string;
    narrator: string | null;
    rating: number | null;
    description: string | null;
    coverUrl: string | null;
    audnexusAsin: string;
    aiReason: string;
  }> = [];
  const seenAsins = new Set<string>();

  for (const rec of aiResponse.recommendations) {
    if (!rec.title || !rec.author) {
      logger.warn('Skipping recommendation with missing title or author');
      continue;
    }

    if (await isAlreadySwiped(userId, rec.title, rec.author)) {
      logger.debug('Skipping already swiped', { title: rec.title });
      continue;
    }

    if (await isInLibrary(userId, rec.title, rec.author, undefined, { titleAuthorRows })) {
      logger.debug('Skipping already in library', { title: rec.title });
      continue;
    }

    try {
      const audnexusMatch = await matchToAudnexus(rec.title, rec.author);

      if (!audnexusMatch) {
        logger.warn('No Audnexus match', { title: rec.title, author: rec.author });
        continue;
      }

      const normalizedAsin = audnexusMatch.asin.toUpperCase();
      if (seenAsins.has(normalizedAsin)) {
        logger.debug('Skipping duplicate recommendation ASIN in batch', {
          title: audnexusMatch.title,
          asin: audnexusMatch.asin,
        });
        continue;
      }

      if (await isAlreadySwiped(userId, audnexusMatch.title, audnexusMatch.author, audnexusMatch.asin)) {
        logger.debug('Skipping already swiped after Audnexus match', {
          title: audnexusMatch.title,
          asin: audnexusMatch.asin,
        });
        continue;
      }

      if (await isInLibrary(userId, audnexusMatch.title, audnexusMatch.author, audnexusMatch.asin, { titleAuthorRows })) {
        logger.debug('Book is in library, skipping', { title: audnexusMatch.title, asin: audnexusMatch.asin });
        continue;
      }

      if (await isAlreadyRequested(userId, audnexusMatch.asin)) {
        logger.debug('Skipping already requested', { title: rec.title });
        continue;
      }

      seenAsins.add(normalizedAsin);
      matched.push({
        userId,
        batchId,
        title: audnexusMatch.title,
        author: audnexusMatch.author,
        narrator: audnexusMatch.narrator,
        rating: audnexusMatch.rating,
        description: audnexusMatch.description,
        coverUrl: audnexusMatch.coverUrl,
        audnexusAsin: audnexusMatch.asin,
        aiReason: rec.reason || 'Recommended based on your preferences',
      });

      if (matched.length >= 10) {
        break;
      }
    } catch (error) {
      logger.warn('Match error', { title: rec.title, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
  }

  logger.info('Matched recommendations', { count: matched.length });

  if (matched.length > 0) {
    await prisma.bookDateRecommendation.createMany({
      data: matched,
    });
  }

  return { ok: true, matchedCount: matched.length };
}

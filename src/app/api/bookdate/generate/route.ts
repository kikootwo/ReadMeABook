/**
 * BookDate: Force Generate New Recommendations
 * Documentation: documentation/features/bookdate-prd.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { generateUserRecommendations } from '@/lib/bookdate/recommendations';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.BookDate.Generate');

async function handler(req: AuthenticatedRequest) {
  try {
    const userId = req.user!.id;

    logger.info('Force generating new recommendations for user', { userId });
    const generated = await generateUserRecommendations(userId, logger);
    if (!generated.ok) {
      return NextResponse.json({ error: generated.error }, { status: generated.status });
    }

    if (generated.matchedCount === 0) {
      return NextResponse.json(
        {
          error: 'Could not find any new recommendations. Try adjusting your settings or check back later.',
        },
        { status: 404 }
      );
    }

    // Return all cached recommendations (excluding swiped ones)
    const allRecommendations = await prisma.bookDateRecommendation.findMany({
      where: {
        userId,
        // Exclude recommendations that have associated swipes
        swipes: {
          none: {},
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 10,
    });

    return NextResponse.json({
      recommendations: allRecommendations,
      source: 'generated',
      generatedCount: generated.matchedCount,
    });

  } catch (error: any) {
    logger.error('Generate error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      {
        error: error.message || 'Failed to generate new recommendations',
        details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  return requireAuth(req, handler);
}

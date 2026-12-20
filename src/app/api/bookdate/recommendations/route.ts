/**
 * BookDate: Get Recommendations
 * Documentation: documentation/features/bookdate-prd.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { generateUserRecommendations } from '@/lib/bookdate/recommendations';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.BookDate.Recommendations');

async function handler(req: AuthenticatedRequest) {
  try {
    const userId = req.user!.id;

    // Check for cached recommendations (exclude any that have been swiped)
    const cached = await prisma.bookDateRecommendation.findMany({
      where: {
        userId,
        // Exclude recommendations that have associated swipes
        swipes: {
          none: {},
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // If there are any cached unswiped recommendations, return them
    if (cached.length > 0) {
      return NextResponse.json({
        recommendations: cached,
        source: 'cache',
        remaining: cached.length,
      });
    }

    // Need to generate new recommendations
    logger.info('Generating new recommendations for user', { userId });
    const generated = await generateUserRecommendations(userId, logger);
    if (!generated.ok) {
      return NextResponse.json({ error: generated.error }, { status: generated.status });
    }

    // Return cached unswiped recommendations
    const allRecommendations = await prisma.bookDateRecommendation.findMany({
      where: {
        userId,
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
    logger.error('Recommendations error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      {
        error: error.message || 'Failed to generate recommendations',
        details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return requireAuth(req, handler);
}

/**
 * Component: Setup Wizard Test Prowlarr API
 * Documentation: documentation/setup-wizard.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { testIndexerServer } from '@/lib/integrations/indexer-server-detect';
import { indexerUrlProblem } from '@/lib/utils/prowlarr-url';
import { requireSetupIncomplete } from '@/lib/middleware/auth';
import { RMABLogger } from '@/lib/utils/logger';
import { readJsonBody } from '@/lib/utils/request-body';

const logger = RMABLogger.create('API.Setup.TestProwlarr');

export async function POST(request: NextRequest) {
  return requireSetupIncomplete(request, async (req) => {
  try {
    const bodyResult = await readJsonBody(req);
    if (!bodyResult.ok) return bodyResult.response;
    const { url, apiKey } = bodyResult.data;

    if (!url || !apiKey) {
      return NextResponse.json(
        { success: false, error: 'URL and API key are required' },
        { status: 400 }
      );
    }

    if (typeof url !== 'string' || typeof apiKey !== 'string') {
      return NextResponse.json({ success: false, error: 'URL and API key must be text' }, { status: 400 });
    }
    const urlProblem = indexerUrlProblem(url);
    if (urlProblem) {
      return NextResponse.json({ success: false, error: urlProblem }, { status: 400 });
    }
    const actualApiKey = apiKey;

    // Prowlarr as always; a Newznab server only when that address answered but not as Prowlarr
    const result = await testIndexerServer(url, actualApiKey);
    // Prowlarr: only enabled indexers. A Newznab server is its one indexer
    const enabledIndexers = result.indexers.filter((indexer) => indexer.enable);

    return NextResponse.json({
      success: true,
      serverType: result.serverType,
      ...(result.serverName ? { serverName: result.serverName } : {}),
      indexerCount: enabledIndexers.length,
      totalIndexers: result.indexers.length,
      indexers: enabledIndexers.map((indexer) => ({
        id: indexer.id,
        name: indexer.name,
        protocol: indexer.protocol,
        supportsRss: indexer.capabilities?.supportsRss !== false, // Default to true if not specified
      })),
    });
  } catch (error) {
    logger.error('Prowlarr test failed', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to connect to Prowlarr',
      },
      { status: 500 }
    );
  }
  });
}

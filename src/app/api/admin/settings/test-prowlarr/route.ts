/**
 * Component: Admin Settings Test Prowlarr API
 * Documentation: documentation/settings-pages.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { testIndexerServer } from '@/lib/integrations/indexer-server-detect';
import { indexerUrlProblem } from '@/lib/utils/prowlarr-url';
import { RMABLogger } from '@/lib/utils/logger';
import { resolveSecretForUrl } from '@/lib/utils/saved-credential';
import { savedProwlarrCredential } from '@/lib/services/saved-credentials.service';
import { readJsonBody } from '@/lib/utils/request-body';

const logger = RMABLogger.create('API.Admin.Settings.TestProwlarr');

export async function POST(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      try {
        const bodyResult = await readJsonBody(request);
        if (!bodyResult.ok) return bodyResult.response;
        const { url, apiKey } = bodyResult.data;

        if (!url || !apiKey) {
          return NextResponse.json(
            { success: false, error: 'URL and API key are required' },
            { status: 400 }
          );
        }

        const urlProblem = typeof url === 'string' ? indexerUrlProblem(url) : 'URL and API key must be text';
        if (urlProblem) {
          return NextResponse.json({ success: false, error: urlProblem }, { status: 400 });
        }

        // A masked API key reuses the saved one — only for the saved Prowlarr URL
        const resolved = await resolveSecretForUrl({
          kind: 'prowlarr',
          url,
          supplied: apiKey,
          missingMessage: 'No stored API key found. Please re-enter your Prowlarr API key.',
          loadSaved: savedProwlarrCredential,
        });
        if (!resolved.ok) {
          return NextResponse.json({ success: false, error: resolved.error }, { status: 400 });
        }
        const actualApiKey = resolved.secret;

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
            supportsRss: indexer.capabilities?.supportsRss !== false,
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
  });
}

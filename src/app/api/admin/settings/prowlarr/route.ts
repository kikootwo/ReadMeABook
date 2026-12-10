/**
 * Component: Admin Prowlarr Settings API
 * Documentation: documentation/settings-pages.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { invalidateProwlarrService } from '@/lib/integrations/prowlarr.service';
import { saveAdminIndexerServer } from '@/lib/integrations/indexer-server-config';
import { indexerUrlProblem } from '@/lib/utils/prowlarr-url';
import { RMABLogger } from '@/lib/utils/logger';
import { resolveSecretForUrl } from '@/lib/utils/saved-credential';
import { savedProwlarrCredential } from '@/lib/services/saved-credentials.service';
import { readJsonBody } from '@/lib/utils/request-body';

const logger = RMABLogger.create('API.Admin.Settings.Prowlarr');

export async function PUT(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      try {
        const bodyResult = await readJsonBody(request);
        if (!bodyResult.ok) return bodyResult.response;
        const { url, apiKey, redetect } = bodyResult.data;

        if (!url || !apiKey) {
          return NextResponse.json(
            { error: 'URL and API key are required' },
            { status: 400 }
          );
        }
        if (typeof url !== 'string' || typeof apiKey !== 'string') {
          return NextResponse.json({ error: 'URL and API key must be text' }, { status: 400 });
        }
        const urlProblem = indexerUrlProblem(url);
        if (urlProblem) {
          return NextResponse.json({ error: urlProblem }, { status: 400 });
        }

        // A masked key keeps the saved one — only when the URL stays the saved URL (checked before saving)
        const resolvedKey = await resolveSecretForUrl({
          kind: 'prowlarr',
          url,
          supplied: apiKey,
          missingMessage: 'No stored API key found. Please re-enter your Prowlarr API key.',
          loadSaved: savedProwlarrCredential,
        });
        if (!resolvedKey.ok) {
          return NextResponse.json({ error: resolvedKey.error }, { status: 400 });
        }

        // Probes the server when the URL or key changed, the client asks for a re-check, or the
        // type is still unconfirmed, then writes URL, key (only a newly entered one), type and indexers together
        const saved = await saveAdminIndexerServer({
          url,
          secret: resolvedKey.secret,
          reusedSaved: resolvedKey.reusedSaved,
          redetect: redetect === true,
        });

        // Invalidate cached singleton so background jobs use new credentials
        invalidateProwlarrService();

        logger.info(`Prowlarr settings updated (server type: ${saved.serverType}${saved.serverTypeConfirmed ? '' : ', not confirmed'})`);

        return NextResponse.json({
          success: true,
          message: saved.serverTypeConfirmed
            ? 'Prowlarr settings updated successfully'
            : saved.serverAnswered
              ? "Settings saved, but the server's type could not be confirmed. On the Indexers tab, test the connection, then save again."
              : 'Settings saved, but the server did not answer, so its type was not checked. On the Indexers tab, test the connection, then save again.',
          serverType: saved.serverType,
          indexersCleared: saved.indexersCleared,
          serverTypeConfirmed: saved.serverTypeConfirmed,
        });
      } catch (error) {
        logger.error('Failed to update Prowlarr settings', { error: error instanceof Error ? error.message : String(error) });
        return NextResponse.json(
          {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to update settings',
          },
          { status: 500 }
        );
      }
    });
  });
}

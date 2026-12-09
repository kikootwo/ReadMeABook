/**
 * Component: Indexer Server Detection (Prowlarr or a Newznab server)
 * Documentation: documentation/phase3/newznab.md
 *
 * Runs only at Test Connection and at save, never at runtime:
 * 1. Ask Prowlarr's indexer list, as always (Test and setup complete: the Prowlarr client's
 *    usual timeout; admin save: ~15 s). Redirects are followed by hand and only on the
 *    configured server; a redirect to another host sends nothing more and counts as
 *    "answered, not Prowlarr". A list means Prowlarr; caps is never asked.
 * 2. Only when that address answered, but not as Prowlarr: ask `t=caps`. A caps document
 *    makes a Newznab candidate, confirmed by a key check (one small search). A caps redirect
 *    is shown as it is.
 * 3. Otherwise the original Prowlarr error stands. No answer at all means no caps request.
 */

import { ProwlarrIndexerListError, ProwlarrService, type Indexer } from './prowlarr.service';
import { NEWZNAB_DETECT_TIMEOUT, NewznabBackend, NewznabRedirectError } from './newznab.service';
import { RMABLogger } from '../utils/logger';
import { urlForLog } from '../utils/prowlarr-url';
import type { IndexerServerType } from '../utils/indexer-server-type';

const logger = RMABLogger.create('IndexerServerDetect');

export interface IndexerServerTestResult {
  serverType: IndexerServerType;
  /** The Newznab server's caps title (or host name); absent for Prowlarr */
  serverName?: string;
  /** Prowlarr: every indexer it lists. Newznab: the one indexer, id 1 */
  indexers: Indexer[];
}

/**
 * Test a URL and key: which server answers there, and its indexers. Throws the error to show.
 * `prowlarrTimeout` bounds the Prowlarr indexer list (default: the Prowlarr client's own timeout).
 */
export async function testIndexerServer(
  url: string,
  apiKey: string,
  options: { prowlarrTimeout?: number } = {}
): Promise<IndexerServerTestResult> {
  let prowlarrError: unknown;
  try {
    const indexers = await new ProwlarrService(url, apiKey).getIndexers({ timeout: options.prowlarrTimeout, sameServerOnly: true });
    return { serverType: 'prowlarr', indexers };
  } catch (error) {
    prowlarrError = error;
  }
  if (!(prowlarrError instanceof ProwlarrIndexerListError) || !prowlarrError.answered) throw prowlarrError;

  const backend = new NewznabBackend(url, apiKey);
  let caps: { title: string | null } | null = null;
  try {
    caps = await backend.probeCaps();
  } catch (error) {
    if (error instanceof NewznabRedirectError) throw error;
    logger.info(`No caps reply from ${urlForLog(url)}: ${(error as Error).message}`);
  }
  if (!caps) throw prowlarrError;

  // A caps document: from here the Newznab server's own error is the one to show
  const indexers = await backend.listIndexers();
  return { serverType: 'newznab', serverName: indexers[0].name, indexers };
}

export interface IndexerServerDetection {
  /** The confirmed type, or null (no answer, refused key, ...) */
  serverType: IndexerServerType | null;
  /** False only when the address did not answer at all (refused, timed out, unknown host) */
  answered: boolean;
}

/**
 * The server type at a URL and key, for a save. Never throws.
 * `prowlarrTimeout` bounds the Prowlarr indexer list (default ~15 s); caps and the key check keep ~15 s.
 */
export async function detectIndexerServer(
  url: string,
  apiKey: string,
  options: { prowlarrTimeout?: number } = {}
): Promise<IndexerServerDetection> {
  const prowlarrTimeout = options.prowlarrTimeout ?? NEWZNAB_DETECT_TIMEOUT;
  try {
    return { serverType: (await testIndexerServer(url, apiKey, { prowlarrTimeout })).serverType, answered: true };
  } catch (error) {
    logger.warn(`Could not confirm the indexer server type at ${urlForLog(url)}: ${(error as Error).message}`);
    const answered = !(error instanceof ProwlarrIndexerListError && !error.answered);
    return { serverType: null, answered };
  }
}

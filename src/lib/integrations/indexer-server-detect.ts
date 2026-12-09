/**
 * Component: Indexer Server Detection (Prowlarr or a Newznab server)
 * Documentation: documentation/phase3/newznab.md
 *
 * Runs only at Test Connection and at save, never at runtime:
 * 1. Ask Prowlarr's indexer list, as always (Test: the Prowlarr client's usual timeout; save:
 *    ~15 s). A list means Prowlarr; caps is never asked.
 * 2. Only when that address answered, but not as Prowlarr: ask `t=caps`. A caps document
 *    makes a Newznab candidate, confirmed by a key check (one small search).
 * 3. Otherwise the original Prowlarr error stands. No answer at all means no caps request.
 */

import { ProwlarrIndexerListError, ProwlarrService, type Indexer } from './prowlarr.service';
import { NEWZNAB_DETECT_TIMEOUT, NewznabBackend } from './newznab.service';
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
    const indexers = await new ProwlarrService(url, apiKey).getIndexers({ timeout: options.prowlarrTimeout });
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
    logger.info(`No caps reply from ${urlForLog(url)}: ${(error as Error).message}`);
  }
  if (!caps) throw prowlarrError;

  // A caps document: from here the Newznab server's own error is the one to show
  const indexers = await backend.listIndexers();
  return { serverType: 'newznab', serverName: indexers[0].name, indexers };
}

/** The server type at a URL and key, or null when it could not be confirmed (no answer, refused key, ...) */
export async function detectIndexerServerType(url: string, apiKey: string): Promise<IndexerServerType | null> {
  try {
    return (await testIndexerServer(url, apiKey, { prowlarrTimeout: NEWZNAB_DETECT_TIMEOUT })).serverType;
  } catch (error) {
    logger.warn(`Could not confirm the indexer server type at ${urlForLog(url)}: ${(error as Error).message}`);
    return null;
  }
}

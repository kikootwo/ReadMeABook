/**
 * Component: Grab Failure Messages per server type
 * Documentation: documentation/phase3/download-clients.md
 */

import { describe, expect, it } from 'vitest';
import { grabFailedMessage, grabFailureLogLine } from '@/lib/utils/grab-failure';
import { DownloadSourceError } from '@/lib/interfaces/download-client.interface';

const failure = (status: number, hop: 'prowlarr' | 'redirect' | 'direct') =>
  new DownloadSourceError('Grab failed', status, 'http://hydra.test:5076', undefined, { hop, redirects: hop === 'redirect' ? 1 : 0 });

describe('grabFailedMessage', () => {
  it('names the Newznab server and points at the API key for 401 and 403', () => {
    expect(grabFailedMessage(failure(401, 'prowlarr'), 'Test Hydra', 'Book', 'newznab')).toBe(
      'Grab failed: the Newznab server returned HTTP 401 for "Book" (Test Hydra). Check the API key in Settings → Indexers.'
    );
    expect(grabFailedMessage(failure(403, 'prowlarr'), 'Test Hydra', 'Book', 'newznab')).toMatch(/Check the API key/);
    expect(grabFailedMessage(failure(500, 'prowlarr'), 'Test Hydra', 'Book', 'newznab')).toBe(
      'Grab failed: the Newznab server returned HTTP 500 for "Book" (Test Hydra)'
    );
    expect(grabFailedMessage(failure(404, 'direct'), 'Test Hydra', 'Book', 'newznab')).toBe(
      'Grab failed: Test Hydra returned HTTP 404 while fetching "Book"'
    );
    for (const status of [401, 403, 500]) {
      expect(grabFailedMessage(failure(status, 'prowlarr'), 'Test Hydra', 'Book', 'newznab')).not.toMatch(/Prowlarr/);
    }
  });

  it('keeps every Prowlarr message byte for byte', () => {
    expect(grabFailedMessage(failure(403, 'prowlarr'), 'Indexer A', 'Book')).toBe(
      'Grab failed: Prowlarr returned HTTP 403 for "Book" (Indexer A). This usually means a reverse proxy asks for a login on ' +
        "Prowlarr's download links (<Prowlarr URL>/<number>/download) while <Prowlarr URL>/api is open."
    );
    expect(grabFailedMessage(failure(500, 'prowlarr'), 'Indexer A', 'Book', 'prowlarr')).toBe('Grab failed: Prowlarr returned HTTP 500 for "Book" (Indexer A)');
    expect(grabFailedMessage(failure(401, 'redirect'), 'Indexer A', 'Book')).toBe('Grab failed: Indexer A returned HTTP 401 for "Book" after a redirect');
    expect(grabFailedMessage(failure(404, 'direct'), 'Indexer A', 'Book')).toBe(
      'Grab failed: Indexer A returned HTTP 404 while fetching "Book" through Prowlarr'
    );
  });
});

describe('grabFailureLogLine', () => {
  it('labels the configured server hop by type', () => {
    expect(grabFailureLogLine(failure(401, 'prowlarr'))).toContain('(the configured Prowlarr address)');
    expect(grabFailureLogLine(failure(401, 'prowlarr'), 'newznab')).toContain('(the configured Newznab server)');
    expect(grabFailureLogLine(failure(401, 'redirect'), 'newznab')).toContain('(a redirect target)');
  });
});

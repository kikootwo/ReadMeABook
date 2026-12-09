/**
 * Component: NZB Upload Names and Source Errors (shared by SABnzbd and NZBGet)
 * Documentation: documentation/phase3/download-clients.md
 */

import type { IndexerServerType } from '../utils/indexer-server-type';

const NZB_NAME_MAX = 150;

/** A release title as a file name: no `/ \ : * ? " < > |` or control characters, at most 150 characters */
export function sanitizeNzbName(title: string): string {
  return title
    .replace(/[/\\:*?"<>|\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NZB_NAME_MAX)
    .trim();
}

/**
 * Upload name for a Newznab `t=get` link sent without Content-Disposition, on a Newznab
 * install only: the release title + `.nzb` (the link's own path would name every job
 * `api.nzb`). Null otherwise, so a Prowlarr install names uploads as it always has.
 */
export function newznabNzbName(url: string, releaseTitle?: string, serverType?: IndexerServerType): string | null {
  if (serverType !== 'newznab' || !releaseTitle) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/\/api$/i.test(parsed.pathname) || parsed.searchParams.get('t') !== 'get') return null;
  const name = sanitizeNzbName(releaseTitle);
  return name ? `${name}.nzb` : null;
}

/** Message for an NZB fetch that got no answer (refused, timed out, unknown host), or null for other errors */
export function nzbSourceUnreachableMessage(code: string | undefined, serverType: IndexerServerType = 'prowlarr'): string | null {
  const newznab = serverType === 'newznab';
  if (code === 'ECONNREFUSED') {
    return `Failed to download NZB file: Connection refused. ${newznab ? 'Is the Newznab server running?' : 'Is Prowlarr running?'}`;
  }
  if (code === 'ETIMEDOUT' || code === 'ENOTFOUND') {
    return `Failed to download NZB file: Connection timed out. ${newznab ? 'Check the Newznab server URL and network.' : 'Check Prowlarr URL and network.'}`;
  }
  return null;
}

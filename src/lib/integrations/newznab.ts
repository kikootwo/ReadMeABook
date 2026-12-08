/**
 * Component: Newznab Backend (used by the Prowlarr service)
 * Documentation: documentation/phase3/newznab.md
 *
 * A Newznab server (an indexer, or an aggregator such as NZBHydra2) can be configured in place of
 * Prowlarr. It is recognised by its caps reply and shown as one usenet indexer.
 */

import axios from 'axios';
import { XMLParser } from 'fast-xml-parser';
import { RMAB_USER_AGENT } from '../utils/user-agent';
import { DOWNLOAD_CLIENT_TIMEOUT, PROWLARR_SEARCH_TIMEOUT } from '../constants/download-timeouts';
import type { TorrentResult } from '../utils/ranking-algorithm';

export const NEWZNAB_INDEXER_ID = 1;

export interface NewznabServer {
  /** `{root}/api`, whether or not the configured URL already ends in `/api` */
  apiUrl: string;
  apiKey: string;
  /** Server title from the caps reply, else its host name */
  name: string;
}

type ItemMetadata = Pick<TorrentResult, 'format' | 'bitrate' | 'hasChapters'>;

interface NewznabAttribute {
  '@_name'?: string;
  '@_value'?: string;
}

interface NewznabItem {
  link?: string;
  enclosure?: { '@_url'?: string };
  guid?: string | { '#text'?: string };
  'newznab:attr'?: NewznabAttribute | NewznabAttribute[];
}

/** A reply that is not what Prowlarr sends: worth asking whether this is a Newznab server. */
export class NotProwlarrError extends Error {
  readonly notProwlarr = true;
}

function parseXml(data: unknown) {
  // Values stay text: result ids can exceed what a number holds
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    htmlEntities: true,
    parseTagValue: false,
  });
  return parser.parse(String(data));
}

async function request(apiUrl: string, params: Record<string, string | number>, timeout: number) {
  const response = await axios.get(apiUrl, {
    params,
    headers: { 'User-Agent': RMAB_USER_AGENT },
    timeout,
    responseType: 'text',
  });
  return parseXml(response.data);
}

/** Throws the server's own message when the key is refused: the caps reply needs none. */
export async function checkNewznabKey(server: NewznabServer): Promise<void> {
  const params = { t: 'search', apikey: server.apiKey, cat: '3030', limit: 1 };
  const parsed = await request(server.apiUrl, params, PROWLARR_SEARCH_TIMEOUT);
  if (parsed?.error) {
    throw new Error(`${server.name}: ${parsed.error['@_description'] || 'unknown error'}`);
  }
}

export function newznabIndexer(server: NewznabServer) {
  return {
    id: NEWZNAB_INDEXER_ID,
    name: server.name,
    enable: true,
    protocol: 'usenet',
    priority: 25,
    capabilities: { supportsRss: true },
  };
}

/**
 * The Newznab server behind a failed Prowlarr call, or null. Only asked when the
 * server answered (an HTTP error, or a reply that is not Prowlarr's).
 */
export async function detectNewznab(
  error: unknown,
  baseUrl: string,
  apiKey: string
): Promise<NewznabServer | null> {
  const failure = error as { response?: unknown; notProwlarr?: boolean } | undefined;
  if (!failure?.response && !failure?.notProwlarr) return null;

  const apiUrl = `${baseUrl.replace(/\/api$/i, '')}/api`;
  try {
    const parsed = await request(apiUrl, { t: 'caps', apikey: apiKey }, DOWNLOAD_CLIENT_TIMEOUT);
    if (parsed?.caps === undefined) return null;
    const title = parsed.caps?.server?.['@_title'];
    return { apiUrl, apiKey, name: String(title || new URL(apiUrl).hostname) };
  } catch {
    return null;
  }
}

/** The id for `t=get`: from the download link, else the item's guid. */
function releaseId(item: NewznabItem): string | null {
  const link = String(item.enclosure?.['@_url'] || item.link || '');
  const fromQuery = /[?&](?:id|guid)=([^&#]+)/i.exec(link)?.[1];
  if (fromQuery) return decodeURIComponent(fromQuery);

  const attribute = [item['newznab:attr'] ?? []].flat().find((a) => (a as NewznabAttribute)?.['@_name'] === 'guid') as NewznabAttribute | undefined;
  const guid = String(attribute?.['@_value'] || (typeof item.guid === 'object' ? item.guid['#text'] : item.guid) || '');
  const lastSegment = guid.split(/[?#]/)[0].split('/').filter(Boolean).pop();
  return lastSegment || null;
}

/**
 * Newznab search; an empty query returns the newest releases (RSS).
 * Download links are the standard `t=get` call on the configured server, without
 * the API key (the download fetcher adds it), whatever links the feed carried.
 */
export async function searchNewznab(
  server: NewznabServer,
  options: { query?: string; categories: number[]; metadata: (title: string) => ItemMetadata }
): Promise<TorrentResult[]> {
  const params: Record<string, string | number> = {
    t: 'search',
    apikey: server.apiKey,
    cat: options.categories.join(','),
    limit: 100,
    extended: 1,
  };
  if (options.query) params.q = options.query;

  const parsed = await request(server.apiUrl, params, PROWLARR_SEARCH_TIMEOUT);

  // Newznab reports errors (wrong key, limits) with HTTP 200
  if (parsed?.error) {
    throw new Error(`${server.name}: ${parsed.error['@_description'] || 'unknown error'}`);
  }
  if (parsed?.rss?.channel === undefined) {
    throw new Error(`${server.name} did not return a search result feed`);
  }

  const results: TorrentResult[] = [];
  for (const item of [parsed.rss.channel?.item ?? []].flat()) {
    const title = String(item.title ?? '');
    const id = releaseId(item);
    if (!title || !id) continue;

    results.push({
      indexer: server.name,
      indexerId: NEWZNAB_INDEXER_ID,
      title,
      size: Number(item.size || item.enclosure?.['@_length'] || 0),
      publishDate: item.pubDate ? new Date(item.pubDate) : new Date(),
      downloadUrl: `${server.apiUrl}?t=get&id=${encodeURIComponent(id)}`,
      infoUrl: item.comments || undefined,
      guid: String(item.guid?.['#text'] ?? item.guid ?? id),
      protocol: 'usenet',
      ...options.metadata(title),
    });
  }

  return results;
}

/**
 * Job name for a `t=get` link served without a file name: the release title, as the
 * link's own path ends in `api` for every release. Null for other links.
 */
export function newznabNzbName(url: string, releaseTitle?: string): string | null {
  if (!releaseTitle || !/\/api\?(?:.*&)?t=get(?:&|$)/i.test(url)) return null;
  const name = releaseTitle.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 150);
  return name ? `${name}.nzb` : null;
}

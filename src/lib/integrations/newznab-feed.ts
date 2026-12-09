/**
 * Component: Torznab/Newznab Feed Parser (Prowlarr RSS and the Newznab server backend)
 * Documentation: documentation/phase3/newznab.md
 *
 * One parser for both feeds. The Prowlarr mode keeps the exact output Prowlarr RSS
 * has always had (pinned by tests/fixtures/prowlarr-rss-golden.json). The Newznab
 * mode reads every value as text (long numeric ids stay exact), never keeps the
 * feed's own download link (real indexers embed the API key in it) and rebuilds
 * each link as `{apiUrl}?t=get&id={id}` from the configured server.
 */

import { XMLParser } from 'fast-xml-parser';
import type { TorrentResult } from '../utils/ranking-algorithm';
import { RMABLogger } from '../utils/logger';
import { newznabGetLink, stripApiKey, type ProwlarrBase } from '../utils/prowlarr-url';

const logger = RMABLogger.create('IndexerFeed');

/** A node of parsed XML: fast-xml-parser output has no static shape */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type XmlNode = any;

export interface FeedError {
  code: string;
  description: string;
}

export interface ParsedFeed {
  results: TorrentResult[];
  /** A Newznab `<error>` reply (description with the key removed), or null */
  error: FeedError | null;
  /** True when the document had an RSS channel (a real search result feed) */
  hasChannel: boolean;
}

export type FeedOptions =
  | { mode: 'prowlarr'; indexerId: number }
  | { mode: 'newznab'; indexerName: string; base: ProwlarrBase; apiKey: string };

/** Audiobook format, bitrate and chapters read from a release title */
export function extractReleaseMetadata(title: string): {
  format?: 'M4B' | 'M4A' | 'MP3' | 'FLAC';
  bitrate?: string;
  hasChapters?: boolean;
} {
  const upperTitle = title.toUpperCase();
  let format: 'M4B' | 'M4A' | 'MP3' | 'FLAC' | undefined;
  if (upperTitle.includes('M4B')) {
    format = 'M4B';
  } else if (upperTitle.includes('M4A')) {
    format = 'M4A';
  } else if (upperTitle.includes('MP3')) {
    format = 'MP3';
  } else if (upperTitle.includes('FLAC')) {
    format = 'FLAC';
  }
  // e.g. "64kbps", "128 KBPS"
  const bitrateMatch = title.match(/(\d+)\s*kbps/i);
  const bitrate = bitrateMatch ? `${bitrateMatch[1]}kbps` : undefined;
  // M4B typically has chapters
  const hasChapters = format === 'M4B' ? true : undefined;
  return { format, bitrate, hasChapters };
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Text of an element that may carry attributes (`{'#text': ...}`) */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (value && typeof value === 'object' && '#text' in value) return textOf((value as Record<string, unknown>)['#text']);
  return '';
}

/** The `id` query parameter of a feed link, or '' (a malformed link or `%` is ignored) */
function idParamOf(value: string): string {
  try {
    return new URL(value).searchParams.get('id')?.trim() ?? '';
  } catch {
    return '';
  }
}

/** Last path segment of a guid URL (or the guid itself when it is not a URL) */
function lastSegmentOf(value: string): string {
  try {
    const segments = new URL(value).pathname.split('/').filter(Boolean);
    return segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]) : '';
  } catch {
    return /^[^\s/?#]+$/.test(value) ? value : '';
  }
}

/** Release id: the link's or guid's `id` param, then the `guid` attribute, then the guid's last segment */
export function releaseIdOf(link: string, guid: string, guidAttr: string): string {
  return idParamOf(link) || idParamOf(guid) || guidAttr.trim() || lastSegmentOf(guid);
}

function parseXml(xml: string, keepText: boolean): XmlNode {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    allowBooleanAttributes: true,
    // Decode numeric references (&#39;, &#x27;, &#233;) plus a short list of named ones
    // (&nbsp;, dashes, curly quotes, &hellip;, currency, &copy;/&reg;/&trade;) in titles/authors.
    // Other named entities (e.g. &eacute;) stay as-is. fast-xml-parser 5.6+ needs this for numeric ones.
    htmlEntities: true,
    ...(keepText ? { parseTagValue: false, parseAttributeValue: false } : {}),
  });
  return parser.parse(typeof xml === 'string' ? xml : String(xml ?? ''));
}

/** Prowlarr RSS items, exactly as getRssFeed has always built them */
function prowlarrItems(items: XmlNode[], indexerId: number): TorrentResult[] {
  const results: TorrentResult[] = [];
  for (const item of items) {
    if (!item) continue;
    try {
      const attrs = Array.isArray(item['torznab:attr']) ? item['torznab:attr'] : [item['torznab:attr']];
      const getAttr = (name: string) => attrs.find((a: XmlNode) => a?.['@_name'] === name)?.['@_value'];
      const seeders = parseInt(getAttr('seeders') || '0', 10);
      const peers = parseInt(getAttr('peers') || '0', 10);
      const leechers = Math.max(0, peers - seeders);
      const metadata = extractReleaseMetadata(item.title || '');
      const downloadUrl = item.link || item.enclosure?.['@_url'] || '';
      if (!downloadUrl || typeof downloadUrl !== 'string' || downloadUrl.trim() === '') {
        logger.warn(` Skipping torrent "${item.title || 'Unknown'}" - missing download URL`);
        continue;
      }
      results.push({
        indexer: item.prowlarrindexer?.['#text'] || item.prowlarrindexer || 'Unknown',
        indexerId,
        title: item.title || '',
        size: parseInt(item.size || '0', 10),
        seeders,
        leechers,
        publishDate: item.pubDate ? new Date(item.pubDate) : new Date(),
        downloadUrl: downloadUrl.trim(),
        infoUrl: item.comments || undefined,
        infoHash: getAttr('infohash'),
        guid: item.guid || '',
        format: metadata.format,
        bitrate: metadata.bitrate,
        hasChapters: metadata.hasChapters,
      });
    } catch (error) {
      logger.error('Failed to parse RSS item', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

/** Newznab items: text values, links rebuilt from the configured server, the feed's link never kept */
function newznabItems(items: XmlNode[], options: Extract<FeedOptions, { mode: 'newznab' }>): TorrentResult[] {
  const results: TorrentResult[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const attrs = [...asArray(item['newznab:attr']), ...asArray(item['torznab:attr'])];
    const getAttr = (name: string) => textOf(attrs.find((a: XmlNode) => a?.['@_name'] === name)?.['@_value']);
    const title = textOf(item.title);
    const guid = textOf(item.guid);
    const id = releaseIdOf(textOf(item.link), guid, getAttr('guid'));
    if (!title || !id) continue;
    const size = parseInt(textOf(item.size) || getAttr('size') || textOf(item.enclosure?.['@_length']) || '0', 10);
    const pubDate = textOf(item.pubDate);
    const published = pubDate ? new Date(pubDate) : new Date();
    const comments = textOf(item.comments);
    const metadata = extractReleaseMetadata(title);
    results.push({
      indexer: options.indexerName,
      indexerId: 1,
      title,
      size: Number.isFinite(size) ? size : 0,
      publishDate: Number.isNaN(published.getTime()) ? new Date() : published,
      downloadUrl: newznabGetLink(options.base, id),
      infoUrl: comments ? stripApiKey(comments, options.apiKey) : undefined,
      guid: stripApiKey(guid || id, options.apiKey),
      format: metadata.format,
      bitrate: metadata.bitrate,
      hasChapters: metadata.hasChapters,
      protocol: 'usenet',
    });
  }
  return results;
}

/** A reply that is not well-formed XML. The message is fixed: it never carries reply or parser text */
export class FeedParseError extends Error {
  readonly name = 'FeedParseError';

  constructor() {
    super('The reply is not a valid feed');
  }
}

/**
 * Parse a Torznab/Newznab XML document (search results, RSS or an `<error>` reply).
 * Throws FeedParseError when the reply is not well-formed XML.
 */
export function parseFeed(xml: string, options: FeedOptions): ParsedFeed {
  const newznab = options.mode === 'newznab';
  let parsed: XmlNode;
  try {
    parsed = parseXml(xml, newznab);
  } catch {
    throw new FeedParseError();
  }
  const errorNode = parsed?.error;
  const error: FeedError | null =
    errorNode && typeof errorNode === 'object'
      ? {
          code: textOf(errorNode['@_code']),
          description: newznab
            ? stripApiKey(textOf(errorNode['@_description']), options.apiKey)
            : textOf(errorNode['@_description']),
        }
      : null;
  const channel = parsed?.rss?.channel;
  const hasChannel = channel !== undefined && channel !== null;
  if (newznab) {
    return { results: newznabItems(asArray(channel?.item), options), error, hasChannel };
  }
  const items = parsed?.rss?.channel?.item || [];
  return { results: prowlarrItems(Array.isArray(items) ? items : [items], options.indexerId), error, hasChannel };
}

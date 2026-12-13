/**
 * Component: Prowlarr Integration Service
 * Documentation: documentation/phase3/prowlarr.md
 */

import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { RMAB_USER_AGENT } from '../utils/user-agent';
import { DOWNLOAD_CLIENT_TIMEOUT, PROWLARR_SEARCH_TIMEOUT } from '../constants/download-timeouts';
import { TorrentResult } from '../utils/ranking-algorithm';
import { RMABLogger } from '../utils/logger';
import { foreignProxyLinkOrigins, parseProwlarrBase, requestUrlForLog, sameServerRedirect, urlForLog } from '../utils/prowlarr-url';
import { MAX_SOURCE_REDIRECT_HOPS } from '../constants/download-source';
import { fallbackTitles, hasUsableResult, searchQueries } from './prowlarr-query-variations';
import { newSearchStats, searchErrorMessage, type SearchStats } from '../utils/indexer-search-failures';
import type { IndexerServerType } from '../utils/indexer-server-type';
import { extractReleaseMetadata, parseFeed } from './newznab-feed';
import { NewznabBackend } from './newznab.service';

// Module-level logger
const logger = RMABLogger.create('Prowlarr');

/** A raw Prowlarr result for debug logs: URL fields reduced to scheme + host (they carry the API key). */
function loggableResult(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') return { value: result };
  const copy: Record<string, unknown> = { ...(result as Record<string, unknown>) };
  for (const field of ['downloadUrl', 'magnetUrl', 'guid', 'infoUrl']) {
    const value = copy[field];
    if (typeof value === 'string' && /^(https?:|magnet:)/i.test(value)) copy[field] = urlForLog(value);
  }
  return copy;
}

/** Scheme + host of a redirect target, for logs */
function redirectHostForLog(location: unknown, currentUrl: string): string {
  if (typeof location !== 'string' || location.trim() === '') return '(no address)';
  try {
    return urlForLog(new URL(location.trim(), currentUrl).href);
  } catch {
    return '(invalid URL)';
  }
}

export interface SearchFilters {
  category?: number; // Deprecated: use categories instead
  categories?: number[]; // Array of category IDs to search
  minSeeders?: number;
  maxResults?: number;
  indexerIds?: number[];
}

export interface SearchVariationOptions {
  /** Custom search terms (admin's, or typed in interactive search): sent as given, no fallback pass */
  exactTitle?: boolean;
}

export interface IndexerCategory {
  id: number;
  name: string;
}

export interface Indexer {
  id: number;
  name: string;
  enable: boolean;
  protocol: string;
  priority: number;
  capabilities?: {
    supportsRss?: boolean;
    categories?: IndexerCategory[];
  };
  fields?: Array<{
    name: string;
    value: any;
  }>;
}

export interface IndexerStats {
  indexers: Array<{
    indexerId: number;
    indexerName: string;
    numberOfQueries: number;
    numberOfGrabs: number;
    numberOfFailedQueries: number;
    averageResponseTime: number;
  }>;
}

interface ProwlarrSearchResult {
  guid: string;
  indexer: string;
  indexerId?: number;
  title: string;
  size: number;
  seeders?: number;     // Optional for NZB/Usenet results
  leechers?: number;    // Optional for NZB/Usenet results
  publishDate: string;
  downloadUrl?: string;  // Torrent file download URL (most indexers)
  magnetUrl?: string;    // Magnet link (public trackers like TPB)
  infoUrl?: string;      // Link to indexer's info page
  infoHash?: string;
  categories?: number[];
  downloadVolumeFactor?: number;
  uploadVolumeFactor?: number;
  indexerFlags?: string[] | number[];  // Can be string names or numeric IDs
  protocol?: string;  // 'torrent' or 'usenet' - provided by Prowlarr API
  [key: string]: any;  // Allow any additional fields from Prowlarr API
}

/** The indexer list request failed. `answered`: Prowlarr's address sent a reply, just not Prowlarr's list */
export class ProwlarrIndexerListError extends Error {
  constructor(readonly answered: boolean) {
    super('Failed to get indexers from Prowlarr');
  }
}

export class ProwlarrService {
  private client: AxiosInstance;
  private baseUrl: string;
  private apiKey: string;
  private defaultCategory = 3030; // Audiobooks category
  /** Set when the stored server type is 'newznab': search, indexers, test and RSS go to it */
  private newznab: NewznabBackend | null;

  constructor(baseUrl: string, apiKey: string, serverType: IndexerServerType = 'prowlarr') {
    this.baseUrl = baseUrl.replace(/\/$/, ''); // Remove trailing slash
    this.apiKey = apiKey;
    this.newznab = serverType === 'newznab' ? new NewznabBackend(this.baseUrl, apiKey) : null;

    this.client = axios.create({
      baseURL: `${this.baseUrl}/api/v1`,
      headers: {
        'User-Agent': RMAB_USER_AGENT,
        'X-Api-Key': this.apiKey,
      },
      timeout: DOWNLOAD_CLIENT_TIMEOUT,
      paramsSerializer: {
        serialize: (params) => {
          // Custom serializer to handle arrays correctly for Prowlarr API
          // indexerIds=[1,2,3] should become indexerIds=1&indexerIds=2&indexerIds=3
          const parts: string[] = [];
          for (const [key, value] of Object.entries(params)) {
            if (Array.isArray(value)) {
              value.forEach(v => parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`));
            } else if (value !== undefined && value !== null) {
              parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
            }
          }
          return parts.join('&');
        },
      },
    });

    // Debug interceptor to log actual outgoing requests. A redirect hop passes an absolute URL the
    // server chose: only scheme, host, port and path are logged, never credentials or its query
    this.client.interceptors.request.use((config) => {
      const target = /^[a-z][a-z\d+.-]*:/i.test(config.url ?? '') ? config.url ?? '' : `${config.baseURL ?? ''}${config.url ?? ''}`;
      logger.debug(`Actual request: ${config.method?.toUpperCase()} ${requestUrlForLog(target)}`, { params: config.params });
      return config;
    });
  }

  /**
   * Search for audiobooks across configured indexers
   * If indexerIds is provided, only searches those indexers
   */
  async search(
    query: string,
    filters?: SearchFilters
  ): Promise<TorrentResult[]> {
    if (this.newznab) return this.searchNewznab(this.newznab, query, filters);
    try {
      const categoriesToSearch = this.categoriesFor(filters);

      const params: Record<string, any> = {
        query,
        type: 'search',
        limit: 100, // Maximum results to return from Prowlarr
        extended: 1, // Enable searching in tags, labels, and metadata
        categories: categoriesToSearch, // Will be serialized as categories=3030&categories=3040 etc
      };

      // Filter by specific indexers if provided
      if (filters?.indexerIds && filters.indexerIds.length > 0) {
        params.indexerIds = filters.indexerIds;
      }

      const response = await this.getOnServer('/search', { params, timeout: PROWLARR_SEARCH_TIMEOUT });
      logger.info(` Raw API response: ${response.data.length} results`);

      // Debug: Log first raw result to see structure and protocol field
      if (response.data.length > 0) {
        const firstResult = response.data[0];
        logger.info(` First raw result - protocol: "${firstResult.protocol}", indexer: "${firstResult.indexer}", title: "${firstResult.title?.substring(0, 50)}..."`);

        // Check protocol distribution in raw results
        const rawProtocols = response.data.reduce((acc: Record<string, number>, r: any) => {
          const proto = r.protocol || 'missing';
          acc[proto] = (acc[proto] || 0) + 1;
          return acc;
        }, {});
        logger.info(`Raw protocol distribution`, { protocols: rawProtocols });
      }

      // Debug: Log first raw result full structure (automatically filtered by LOG_LEVEL)
      if (response.data.length > 0) {
        logger.debug('Sample raw result from API', loggableResult(response.data[0]));
      }

      // Transform Prowlarr results to our format
      const results = response.data
        .map((result: ProwlarrSearchResult, index: number) => {
          const transformed = this.transformResult(result);
          if (!transformed) {
            // Log the full raw result that was skipped (automatically filtered by LOG_LEVEL)
            logger.debug(`Result #${index + 1} was skipped`, { rawData: loggableResult(result) });
          }
          return transformed;
        })
        .filter((result: TorrentResult | null) => result !== null) as TorrentResult[];
      this.logForeignProxyLinks(results);

      const filtered = await this.applyFilters(results, filters);
      logger.info(`Search for "${query}" returned ${filtered.length} results`);

      return filtered;
    } catch (error) {
      logger.error('Search failed', { error: error instanceof Error ? error.message : String(error) });
      throw new Error(
        `Failed to search Prowlarr: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  /** Priority: filters.categories > filters.category > the audiobook category */
  private categoriesFor(filters?: SearchFilters): number[] {
    if (filters?.categories && filters.categories.length > 0) return filters.categories;
    if (filters?.category) return [filters.category];
    return [this.defaultCategory];
  }

  /** Protocol filter (configured download clients), then minSeeders (torrents only) and maxResults */
  private async applyFilters(results: TorrentResult[], filters?: SearchFilters): Promise<TorrentResult[]> {
    let filtered = await this.filterByProtocol(results);
    if (filters?.minSeeders) {
      // NZB results have no seeders: never filtered by them
      filtered = filtered.filter((r) => r.seeders === undefined || r.seeders >= (filters.minSeeders || 0));
    }
    if (filters?.maxResults) {
      filtered = filtered.slice(0, filters.maxResults);
    }
    return filtered;
  }

  /** A Newznab server is one indexer (id 1): a search limited to other ids sends nothing */
  private async searchNewznab(backend: NewznabBackend, query: string, filters?: SearchFilters): Promise<TorrentResult[]> {
    if (filters?.indexerIds && filters.indexerIds.length > 0 && !filters.indexerIds.includes(1)) return [];
    try {
      const results = await backend.search(query, this.categoriesFor(filters));
      const filtered = await this.applyFilters(results, filters);
      logger.info(`Search for "${query}" returned ${filtered.length} results`);
      return filtered;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error(`Indexer search failed: ${message}`);
      throw new Error(`Indexer search failed: ${message}`);
    }
  }

  /** One line per search when Prowlarr published its download links on another address (a proxy rewriting Host). */
  private logForeignProxyLinks(results: TorrentResult[]): void {
    const base = parseProwlarrBase(this.baseUrl);
    const origins = foreignProxyLinkOrigins(results.map((r) => r.downloadUrl), base);
    if (base && origins.length > 0) {
      logger.info(`Prowlarr published download links on ${origins.join(', ')}; using the configured address ${base.origin} instead`);
    }
  }

  /**
   * Search with query variations, then deduplicate by guid.
   * First pass: "title author" then "title" (blank author: "title" once; no query is ever empty).
   * Fallback pass (#316), only when the first pass found nothing that names the title: the title
   * without punctuation inside its words, then without its subtitle, each as "variation author"
   * then "variation", stopping at the first query that names the title. Skipped for an exact
   * title (custom search terms) and when every first-pass query failed.
   * `stats` (optional out-param): every query sent and every one that failed, so callers can tell
   * "nothing found" from "the search failed" (#522).
   */
  async searchWithVariations(
    title: string,
    author: string,
    filters?: SearchFilters,
    options: SearchVariationOptions = {},
    stats: SearchStats = newSearchStats()
  ): Promise<TorrentResult[]> {
    const allResults: TorrentResult[] = [];
    const sent: string[] = [];
    let succeeded = 0;

    const run = async (query: string): Promise<TorrentResult[]> => {
      sent.push(query);
      stats.queriesSent++;
      try {
        const results = await this.search(query, filters);
        logger.info(`Query "${query}" returned ${results.length} results`);
        succeeded++;
        allResults.push(...results);
        return results;
      } catch (error) {
        logger.error(`Query "${query}" failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        // Continue with other queries even if one fails; the caller sees the failure in stats
        stats.queriesFailed++;
        stats.failures.push({ query, message: searchErrorMessage(error) });
        return [];
      }
    };

    const queries = searchQueries(title, author);
    logger.info(`Searching with ${queries.length} query variations`, { queries });
    for (const query of queries) await run(query);

    if (!options.exactTitle && succeeded > 0 && !hasUsableResult(title, allResults)) {
      const fallback: string[] = [];
      for (const variation of fallbackTitles(title)) fallback.push(...searchQueries(variation, author, [...sent, ...fallback]));
      if (fallback.length > 0) {
        logger.info('First pass found nothing that names the title; trying fallback variations', { queries: fallback });
      }
      for (const query of fallback) {
        if (hasUsableResult(title, await run(query))) break;
      }
    }

    const deduplicated = this.deduplicateResults(allResults);
    logger.info(`Multi-query search: ${allResults.length} total → ${deduplicated.length} after dedup (${allResults.length - deduplicated.length} duplicates removed)`);

    return deduplicated;
  }

  /**
   * Deduplicate results by guid, preserving order (first occurrence wins)
   */
  private deduplicateResults(results: TorrentResult[]): TorrentResult[] {
    const seen = new Set<string>();
    return results.filter(result => {
      if (seen.has(result.guid)) {
        return false;
      }
      seen.add(result.guid);
      return true;
    });
  }

  /**
   * Get list of configured indexers. A redirect off the configured server sends nothing more and
   * counts as "answered, not Prowlarr". Every request follows redirects this way (`getOnServer`).
   */
  async getIndexers(options: { timeout?: number } = {}): Promise<Indexer[]> {
    if (this.newznab) return this.newznab.listIndexers();
    let data: unknown;
    try {
      data = (await this.getOnServer('/indexer', { timeout: options.timeout })).data;
    } catch (error) {
      logger.error('Failed to get indexers', { error: error instanceof Error ? error.message : String(error) });
      throw new ProwlarrIndexerListError(axios.isAxiosError(error) && !!error.response);
    }
    if (!Array.isArray(data)) {
      logger.error('Failed to get indexers: the reply is not an indexer list');
      throw new ProwlarrIndexerListError(true);
    }
    return data as Indexer[];
  }

  /** A key-carrying API GET (`path` under `/api/v1`) that follows redirects only on the configured server */
  private getOnServer(path: string, options: { params?: Record<string, unknown>; timeout?: number } = {}): Promise<AxiosResponse> {
    return this.followOnServer(path, (url, firstHop) => this.client.get(url, {
      ...(firstHop && options.params ? { params: options.params } : {}),
      maxRedirects: 0,
      ...(options.timeout ? { timeout: options.timeout } : {}),
    }));
  }

  /**
   * Sends `send` with `maxRedirects: 0` and follows each redirect by hand while it stays on the
   * configured server (`sameServerRedirect`), up to MAX_SOURCE_REDIRECT_HOPS. A followed hop goes
   * to the Location as given (its query included; params only go with the first hop). A redirect
   * anywhere else sends nothing more and rejects with the 3xx error, as any failed request.
   */
  private async followOnServer(start: string, send: (url: string, firstHop: boolean) => Promise<AxiosResponse>): Promise<AxiosResponse> {
    const base = parseProwlarrBase(this.baseUrl);
    let url = start;
    for (let hop = 0; ; hop++) {
      try {
        return await send(url, hop === 0);
      } catch (error) {
        const reply = (error as { response?: { status?: number; headers?: Record<string, unknown> } } | null)?.response;
        const status = reply?.status;
        if (!status || status < 300 || status >= 400 || hop >= MAX_SOURCE_REDIRECT_HOPS) throw error;
        const current = url.startsWith('/') ? `${this.baseUrl}/api/v1${url}` : url;
        const location = reply?.headers?.location;
        const next = sameServerRedirect(location, current, base);
        if (!next) {
          logger.warn(`Not following a redirect from ${urlForLog(current)} to ${redirectHostForLog(location, current)}: only the configured server gets the API key`);
          throw error;
        }
        url = next;
      }
    }
  }

  /**
   * Test connection to Prowlarr
   */
  async testConnection(): Promise<boolean> {
    if (this.newznab) return this.newznab.ping();
    try {
      await this.getOnServer('/health');
      return true;
    } catch (error) {
      logger.error('Connection test failed', { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /**
   * Get indexer statistics
   */
  async getStats(): Promise<IndexerStats> {
    if (this.newznab) throw new Error('Indexer statistics are not available for a Newznab server');
    try {
      const response = await this.getOnServer('/indexerstats');
      return response.data;
    } catch (error) {
      logger.error('Failed to get stats', { error: error instanceof Error ? error.message : String(error) });
      throw new Error('Failed to get indexer statistics');
    }
  }

  /**
   * Get RSS feed for a specific indexer
   * Returns recent releases from the indexer's RSS feed
   * Uses true RSS feed endpoint to avoid burdening indexers with searches
   */
  async getRssFeed(indexerId: number): Promise<TorrentResult[]> {
    if (this.newznab) return this.getNewznabRss(this.newznab, indexerId);
    try {
      // Prowlarr RSS endpoint: /{indexerId}/api?apikey={key}&t=search&cat=3030
      const rssUrl = `${this.baseUrl}/${indexerId}/api`;

      const params = { apikey: this.apiKey, t: 'search', cat: this.defaultCategory.toString(), limit: 100, extended: 1 };
      // The key rides in the query: a redirect that keeps it is followed only on the configured server
      const response = await this.followOnServer(rssUrl, (url, firstHop) => axios.get(url, {
        ...(firstHop ? { params } : {}),
        headers: {
          'User-Agent': RMAB_USER_AGENT,
        },
        timeout: DOWNLOAD_CLIENT_TIMEOUT,
        maxRedirects: 0,
        responseType: 'text', // Get XML as text
      }));

      // An <error> reply or a page that is not a feed gives no results, as it always has
      const { results } = parseFeed(response.data, { mode: 'prowlarr', indexerId });
      logger.info(`RSS feed for indexer ${indexerId} returned ${results.length} results`);

      return results;
    } catch (error) {
      logger.error(`Failed to get RSS feed for indexer ${indexerId}`, { error: error instanceof Error ? error.message : String(error) });
      throw new Error(`Failed to get RSS feed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /** Newznab RSS: the latest audiobook releases (a search without `q`) of the one indexer, id 1 */
  private async getNewznabRss(backend: NewznabBackend, indexerId: number): Promise<TorrentResult[]> {
    if (indexerId !== 1) return [];
    try {
      const results = await backend.search(undefined, [this.defaultCategory], DOWNLOAD_CLIENT_TIMEOUT); // as Prowlarr RSS
      logger.info(`RSS feed for indexer ${indexerId} returned ${results.length} results`);
      return results;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error(`Failed to get RSS feed for indexer ${indexerId}: ${message}`);
      throw new Error(`Failed to get RSS feed: ${message}`);
    }
  }

  /**
   * Get RSS feeds from all enabled indexers
   */
  async getAllRssFeeds(indexerIds: number[]): Promise<TorrentResult[]> {
    // All indexers at once (each has its own timeout); results keep indexer order
    const settled = await Promise.allSettled(indexerIds.map((indexerId) => this.getRssFeed(indexerId)));
    const allResults: TorrentResult[] = [];
    settled.forEach((outcome, i) => {
      if (outcome.status === 'fulfilled') {
        allResults.push(...outcome.value);
      } else {
        // Continue with other indexers even if one fails
        const error = outcome.reason;
        logger.error(`Failed to get RSS feed for indexer ${indexerIds[i]}`, { error: error instanceof Error ? error.message : String(error) });
      }
    });

    logger.info(`RSS feeds from ${indexerIds.length} indexers returned ${allResults.length} total results`);

    return allResults;
  }

  /**
   * Filter results based on configured download client protocols
   * If both clients configured: return all results
   * If only one client configured: return only matching protocol results
   */
  private async filterByProtocol(results: TorrentResult[]): Promise<TorrentResult[]> {
    try {
      // Get configured download clients
      const { getDownloadClientManager } = await import('../services/download-client-manager.service');
      const { getConfigService } = await import('../services/config.service');
      const config = await getConfigService();
      const manager = getDownloadClientManager(config);

      const hasTorrentClient = await manager.hasClientForProtocol('torrent');
      const hasUsenetClient = await manager.hasClientForProtocol('usenet');

      // Debug: Log protocol distribution
      const protocolCounts = results.reduce((acc, r) => {
        const proto = r.protocol || 'unknown';
        acc[proto] = (acc[proto] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);
      logger.debug(`Protocol distribution in ${results.length} results`, { protocols: protocolCounts });

      // Debug: Log first few results to see their protocols
      if (results.length > 0 && results.length <= 5) {
        results.forEach((r, i) => {
          logger.info(` Result ${i + 1}: protocol="${r.protocol || 'undefined'}", url="${urlForLog(r.downloadUrl)}"`);
        });
      } else if (results.length > 5) {
        logger.info(` First 3 results:`);
        results.slice(0, 3).forEach((r, i) => {
          logger.info(`   ${i + 1}: protocol="${r.protocol || 'undefined'}", isNZB=${ProwlarrService.isNZBResult(r)}`);
        });
      }

      // If both clients configured, return all results (best result selected across all protocols)
      if (hasTorrentClient && hasUsenetClient) {
        logger.info(` Both torrent and usenet clients configured, returning all ${results.length} results`);
        return results;
      }

      // If only torrent client configured, filter for torrent results
      if (hasTorrentClient) {
        const filtered = results.filter(result => !ProwlarrService.isNZBResult(result));
        logger.info(` Filtered ${results.length} results to ${filtered.length} torrent results for qBittorrent`);
        return filtered;
      }

      // If only usenet client configured, filter for NZB results
      if (hasUsenetClient) {
        const filtered = results.filter(result => ProwlarrService.isNZBResult(result));
        logger.info(` Filtered ${results.length} results to ${filtered.length} NZB results for SABnzbd`);
        return filtered;
      }

      // No clients configured - return empty
      logger.warn('No download clients configured, returning empty results');
      return [];
    } catch (error) {
      logger.error('Failed to filter by protocol, returning all results', { error: error instanceof Error ? error.message : String(error) });
      return results; // Fallback: return unfiltered if config fails
    }
  }

  /**
   * Detect if a result is an NZB download (Usenet) or torrent (BitTorrent)
   * Static method for protocol detection
   */
  static isNZBResult(result: TorrentResult): boolean {
    // Check protocol field first (most reliable - provided by Prowlarr API)
    if (result.protocol) {
      return result.protocol.toLowerCase() === 'usenet';
    }

    // Fallback to URL pattern detection if protocol not provided
    const url = result.downloadUrl.toLowerCase();

    // Check file extension
    if (url.endsWith('.nzb')) {
      return true;
    }

    // Check URL path patterns common in Newznab APIs
    if (url.includes('/nzb/') || url.includes('&t=get') || url.includes('/getnzb')) {
      return true;
    }

    return false;
  }

  /**
   * Transform Prowlarr result to our TorrentResult format
   */
  private transformResult(result: ProwlarrSearchResult): TorrentResult | null {
    try {
      // Get download URL - prefer downloadUrl (torrent file), fallback to magnetUrl (magnet link)
      const downloadUrl = result.downloadUrl || result.magnetUrl || '';

      // Validate we have a valid download URL
      if (!downloadUrl || typeof downloadUrl !== 'string' || downloadUrl.trim() === '') {
        logger.warn(` Skipping result "${result.title}" - missing both downloadUrl and magnetUrl`);
        return null;
      }

      // Extract metadata from title
      const metadata = extractReleaseMetadata(result.title);

      // Extract flags from result
      const flags = this.extractFlags(result);

      return {
        indexer: result.indexer,
        indexerId: result.indexerId,
        title: result.title,
        size: result.size,
        seeders: result.seeders,
        leechers: result.leechers,
        publishDate: new Date(result.publishDate),
        downloadUrl: downloadUrl.trim(),
        infoUrl: result.infoUrl,
        infoHash: result.infoHash,
        guid: result.guid,
        format: metadata.format,
        bitrate: metadata.bitrate,
        hasChapters: metadata.hasChapters,
        flags: flags.length > 0 ? flags : undefined,
        protocol: result.protocol, // 'torrent' or 'usenet'
      };
    } catch (error) {
      logger.error('Failed to transform result', { title: result?.title, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * Extract indexer flags from Prowlarr result
   */
  private extractFlags(result: ProwlarrSearchResult): string[] {
    const flags: string[] = [];

    // Primary method: Check for indexerFlags array (can be strings or numbers)
    if (result.indexerFlags && Array.isArray(result.indexerFlags)) {
      result.indexerFlags.forEach(flag => {
        if (typeof flag === 'string' && flag.trim()) {
          flags.push(flag.trim());
        }
        // Skip numeric flags - we can't map those to user-friendly names without indexer-specific mapping
      });
    }

    // Also check for common alternative field names Prowlarr might use
    const possibleFlagFields = ['flags', 'tags', 'labels'];
    for (const fieldName of possibleFlagFields) {
      const fieldValue = result[fieldName];
      if (fieldValue && Array.isArray(fieldValue)) {
        fieldValue.forEach((flag: any) => {
          if (typeof flag === 'string' && flag.trim() && !flags.includes(flag.trim())) {
            flags.push(flag.trim());
          }
        });
      }
    }

    // Fallback: Derive flags from volume factors only if no flags were found
    if (flags.length === 0) {
      if (result.downloadVolumeFactor !== undefined && result.downloadVolumeFactor === 0) {
        flags.push('Freeleech');
      } else if (result.downloadVolumeFactor !== undefined && result.downloadVolumeFactor < 1) {
        flags.push('Partial Freeleech');
      }

      if (result.uploadVolumeFactor !== undefined && result.uploadVolumeFactor > 1) {
        flags.push('Double Upload');
      }
    }

    // Log detected flags for debugging
    if (flags.length > 0) {
      logger.info(` ✓ Detected flags for "${result.title.substring(0, 50)}...": [${flags.join(', ')}]`);
    }

    return flags;
  }
}

// Singleton instance
let prowlarrService: ProwlarrService | null = null;

/**
 * Invalidate the cached ProwlarrService singleton.
 * Must be called after updating Prowlarr URL or API key so that
 * background jobs (search, RSS monitor, etc.) pick up the new credentials.
 */
export function invalidateProwlarrService(): void {
  if (prowlarrService) {
    logger.info('Prowlarr service singleton invalidated — will reconnect with new credentials on next use');
  }
  prowlarrService = null;
}

export async function getProwlarrService(): Promise<ProwlarrService> {
  if (!prowlarrService) {
    const { getProwlarrConnection } = await import('./prowlarr-connection');
    const { baseUrl, apiKey, serverType } = await getProwlarrConnection();

    if (!apiKey) {
      throw new Error(serverType === 'newznab' ? 'Indexer server API key not configured' : 'Prowlarr API key not configured');
    }

    prowlarrService = new ProwlarrService(baseUrl, apiKey, serverType);

    // Test connection
    const isConnected = await prowlarrService.testConnection();
    if (!isConnected) {
      logger.warn('Connection test failed');
    }
  }

  return prowlarrService;
}

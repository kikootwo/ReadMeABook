/**
 * Component: Newznab Server Backend (one indexer or NZBHydra2, in place of Prowlarr)
 * Documentation: documentation/phase3/newznab.md
 *
 * Used by ProwlarrService when the stored server type is 'newznab'. Every request:
 * - goes to the configured server's API path only, with `maxRedirects: 0` (a 3xx fails);
 * - carries the key only as the `apikey` query parameter, never as a header;
 * - logs only the server's scheme + host and an error message (never params, config or headers);
 * - every error message has the key removed, and a reply that is not a valid feed gives a
 *   fixed message with none of the reply in it.
 */

import axios from 'axios';
import { XMLParser } from 'fast-xml-parser';
import { RMAB_USER_AGENT } from '../utils/user-agent';
import { RMABLogger } from '../utils/logger';
import { PROWLARR_SEARCH_TIMEOUT } from '../constants/download-timeouts';
import { newznabApiPath, parseProwlarrBase, stripApiKey, urlForLog, type ProwlarrBase } from '../utils/prowlarr-url';
import { parseFeed, type ParsedFeed, type XmlNode } from './newznab-feed';
import type { TorrentResult } from '../utils/ranking-algorithm';
import type { Indexer } from './prowlarr.service';

const logger = RMABLogger.create('Newznab');

/** Per-request timeout for connection tests and type detection (ms) */
export const NEWZNAB_DETECT_TIMEOUT = 15000;

/** The audiobook category, as Prowlarr RSS uses it */
const AUDIOBOOK_CATEGORY = 3030;

/** A Newznab request that failed. `answered`: the server sent an HTTP reply (any status) */
export class NewznabError extends Error {
  readonly name = 'NewznabError';

  constructor(message: string, readonly answered: boolean, readonly code?: string) {
    super(message);
  }
}

/** The server answered with a redirect: shown as it is, never as a Prowlarr error */
export class NewznabRedirectError extends NewznabError {
  constructor(message: string) {
    super(message, true);
  }
}

export class NewznabBackend {
  private readonly base: ProwlarrBase | null;
  private serverName: string | null = null;

  constructor(baseUrl: string, private readonly apiKey: string) {
    this.base = parseProwlarrBase(baseUrl);
  }

  /** Every NewznabError is made here, so no message can carry the key */
  private fail(message: string, answered: boolean, code?: string): NewznabError {
    return new NewznabError(stripApiKey(message, this.apiKey), answered, code);
  }

  private requireBase(): ProwlarrBase {
    if (!this.base) throw this.fail('Invalid indexer server URL', false);
    return this.base;
  }

  /** Name for messages and results before caps has answered: the configured host name */
  get hostLabel(): string {
    return this.base?.hostname ?? 'Newznab server';
  }

  /** One GET to the API path. Returns the body as text; throws NewznabError with no URL or key in it */
  private async request(params: Record<string, string | number>, timeout: number): Promise<string> {
    const base = this.requireBase();
    // Requests (only) may carry the configured user:pass@, which axios turns into basic auth
    const url = `${base.protocol}//${base.userinfo}${base.host}${newznabApiPath(base)}`;
    try {
      const response = await axios.get(url, {
        params: { ...params, apikey: this.apiKey },
        headers: { 'User-Agent': RMAB_USER_AGENT },
        maxRedirects: 0,
        validateStatus: (status: number) => status >= 200 && status < 300,
        responseType: 'text',
        timeout,
      });
      return typeof response.data === 'string' ? response.data : String(response.data ?? '');
    } catch (error) {
      throw this.toNewznabError(error);
    }
  }

  private toNewznabError(error: unknown): NewznabError {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      if (status && status >= 300 && status < 400) {
        return new NewznabRedirectError(stripApiKey('the server redirected; enter the final address', this.apiKey));
      }
      if (status) return this.fail(`HTTP ${status}`, true);
      return this.fail(error.message || 'No response', false, error.code);
    }
    return this.fail(error instanceof Error ? error.message : String(error), false);
  }

  /** `t=caps`: the server's title when the reply is a caps document, null when it answered something else */
  async probeCaps(timeout = NEWZNAB_DETECT_TIMEOUT): Promise<{ title: string | null } | null> {
    const body = await this.request({ t: 'caps' }, timeout);
    let caps: XmlNode;
    try {
      caps = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false }).parse(body)?.caps;
    } catch {
      return null;
    }
    if (caps === undefined || caps === null) return null;
    const title = typeof caps?.server?.['@_title'] === 'string' ? caps.server['@_title'].trim() : '';
    this.serverName = title || this.hostLabel;
    return { title: title || null };
  }

  /** True when the server answers `t=caps` with a caps document */
  async ping(): Promise<boolean> {
    try {
      return (await this.probeCaps()) !== null;
    } catch (error) {
      logger.warn(`Connection test to ${urlForLog(this.base?.origin)} failed: ${(error as Error).message}`);
      return false;
    }
  }

  /** Display name: the caps title, else the host name. Caps is asked again until it answers */
  async name(): Promise<string> {
    if (this.serverName) return this.serverName;
    try {
      await this.probeCaps();
    } catch {
      // The host name stands in until a later instance reaches caps
    }
    return this.serverName ?? this.hostLabel;
  }

  private async searchFeed(params: Record<string, string | number>, timeout: number): Promise<{ feed: ParsedFeed; name: string }> {
    const name = await this.name();
    const body = await this.request({ t: 'search', ...params }, timeout);
    const base = this.requireBase();
    let feed: ParsedFeed;
    try {
      feed = parseFeed(body, { mode: 'newznab', indexerName: name, base, apiKey: this.apiKey });
    } catch {
      // FeedParseError, or anything else reading the reply: never the reply's own text
      throw this.fail(`${name} sent a reply that is not a valid feed`, true);
    }
    if (feed.error) throw this.fail(`${name}: ${feed.error.description || `error ${feed.error.code}`}`, true);
    if (!feed.hasChannel) throw this.fail(`${name} did not return a search result feed`, true);
    return { feed, name };
  }

  /** The key check: one small search. Throws the server's own description when it refuses the key */
  async checkKey(timeout = NEWZNAB_DETECT_TIMEOUT): Promise<void> {
    await this.searchFeed({ cat: AUDIOBOOK_CATEGORY, limit: 1 }, timeout);
  }

  /** The single indexer a Newznab server stands for (id 1, Usenet), after the key check */
  async listIndexers(): Promise<Indexer[]> {
    await this.checkKey(); // asks caps first when no name is known yet
    const name = await this.name();
    return [{ id: 1, name, enable: true, protocol: 'usenet', priority: 25, capabilities: { supportsRss: true } }];
  }

  /** `t=search`, with `q` only for a query (RSS sends none). Results carry rebuilt `t=get` links */
  async search(query: string | undefined, categories: number[], timeout = PROWLARR_SEARCH_TIMEOUT): Promise<TorrentResult[]> {
    const params: Record<string, string | number> = { cat: categories.join(','), limit: 100, extended: 1 };
    if (query !== undefined) params.q = query;
    const { feed } = await this.searchFeed(params, timeout);
    logger.info(`${urlForLog(this.base?.origin)} returned ${feed.results.length} results`);
    return feed.results;
  }
}

/**
 * Component: Torznab/Newznab Feed Parser Tests (Newznab mode)
 * Documentation: documentation/phase3/newznab.md
 *
 * Prowlarr mode is pinned by prowlarr-rss.golden.test.ts.
 */

import { describe, expect, it } from 'vitest';
import { parseFeed, releaseIdOf } from '@/lib/integrations/newznab-feed';
import { parseProwlarrBase } from '@/lib/utils/prowlarr-url';
import { GOLDEN_FEEDS } from '../fixtures/prowlarr-rss-golden';
import { ITEM, KEY, feedXml } from '../fixtures/newznab-feeds';

const BASE = parseProwlarrBase('http://u:p@hydra.test:5076/hydra')!;
const parse = (xml: string) => parseFeed(xml, { mode: 'newznab', indexerName: 'Test Hydra', base: BASE, apiKey: KEY });

describe('parseFeed (Newznab)', () => {
  it('builds a Usenet result with the id as text and a rebuilt link without key or credentials', () => {
    const { results, error, hasChannel } = parse(feedXml(ITEM));
    expect(error).toBeNull();
    expect(hasChannel).toBe(true);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      indexer: 'Test Hydra',
      indexerId: 1,
      title: 'Author - Book [M4B]',
      size: 1000,
      protocol: 'usenet',
      format: 'M4B',
      downloadUrl: 'http://hydra.test:5076/hydra/api?t=get&id=123456789012345678901',
      guid: 'http://hydra.test:5076/details/123456789012345678901',
      infoUrl: 'http://hydra.test:5076/details/123456789012345678901',
    });
    expect(results[0].publishDate.toISOString()).toBe('2024-01-01T10:00:00.000Z');
    expect(JSON.stringify(results)).not.toContain(KEY);
    expect(JSON.stringify(results)).not.toContain('indexer-cdn.test');
  });

  it('takes the id from the newznab guid attribute, then the guid path, and keeps numeric titles as text', () => {
    const items = `
      <item><title>1984</title><guid>http://hydra.test:5076/details/x</guid><newznab:attr name="guid" value="0042" /></item>
      <item><title>Book Two</title><guid isPermaLink="true">http://hydra.test:5076/details/abc%20def</guid></item>`;
    const { results } = parse(feedXml(items));
    expect(results.map((r) => [r.title, r.downloadUrl])).toEqual([
      ['1984', 'http://hydra.test:5076/hydra/api?t=get&id=0042'],
      ['Book Two', 'http://hydra.test:5076/hydra/api?t=get&id=abc%20def'],
    ]);
  });

  it('reads a single item and torznab attributes too', () => {
    const one = '<item><title>Solo</title><link>http://hydra.test:5076/api?t=get&amp;id=-77</link><torznab:attr name="size" value="99" /></item>';
    const { results } = parse(feedXml(one));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ size: 99, downloadUrl: 'http://hydra.test:5076/hydra/api?t=get&id=-77' });
  });

  it('skips items without a title or an id, and survives a malformed % in a link', () => {
    const items = `
      <item><guid>http://hydra.test:5076/details/1</guid></item>
      <item><title>No id</title><link>http://hydra.test:5076/api?t=get</link></item>
      <item><title>Bad escape</title><guid>http://hydra.test:5076/details/%E0%A4%A</guid></item>
      <item><title>Kept</title><guid>plain-id</guid></item>`;
    const { results } = parse(feedXml(items));
    expect(results.map((r) => r.title)).toEqual(['Kept']);
  });

  it('returns the error reply with the key removed, and flags a document without a channel', () => {
    const errored = parse(`<error code="100" description="Wrong key ${KEY}" />`);
    expect(errored.error).toEqual({ code: '100', description: 'Wrong key REDACTED' });
    expect(errored.hasChannel).toBe(false);
    expect(parse('<html><body>login</body></html>')).toEqual({ results: [], error: null, hasChannel: false });
    expect(parse(feedXml('')).hasChannel).toBe(true);
  });

  it('keeps the Prowlarr mode free of error handling changes (no throw, no results)', () => {
    const { results, error } = parseFeed(GOLDEN_FEEDS.error, { mode: 'prowlarr', indexerId: 5 });
    expect(results).toEqual([]);
    expect(error).toEqual({ code: '100', description: 'Invalid API Key' });
  });
});

describe('releaseIdOf', () => {
  it('prefers the link id, then the guid id, then the guid attribute, then the guid path', () => {
    expect(releaseIdOf('http://a.test/api?t=get&id=L', 'http://a.test/details/G?id=Q', 'A')).toBe('L');
    expect(releaseIdOf('', 'http://a.test/details/G?id=Q', 'A')).toBe('Q');
    expect(releaseIdOf('', 'http://a.test/details/G', 'A')).toBe('A');
    expect(releaseIdOf('', 'http://a.test/details/G', '')).toBe('G');
    expect(releaseIdOf('not a url', 'bare-id', '')).toBe('bare-id');
    expect(releaseIdOf('', '', '')).toBe('');
  });
});

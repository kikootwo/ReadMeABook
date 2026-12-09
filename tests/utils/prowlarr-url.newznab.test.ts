/**
 * Component: Newznab download-link rules (which links may carry the key)
 * Documentation: documentation/phase3/newznab.md
 */

import { describe, expect, it } from 'vitest';
import {
  indexerUrlProblem,
  isNewznabGetUrl,
  isProwlarrDownloadUrl,
  newznabApiUrl,
  newznabGetLink,
  parseProwlarrBase,
  toConfiguredProwlarrUrl,
} from '@/lib/utils/prowlarr-url';
import { parseServerType } from '@/lib/utils/indexer-server-type';

const ROOT = parseProwlarrBase('http://hydra.test:5076')!;
const SUBPATH = parseProwlarrBase('http://hydra.test:5076/hydra')!;
const API_BASE = parseProwlarrBase('https://nzb.test/api')!;
const WITH_CREDS = parseProwlarrBase('http://u:p@hydra.test:5076')!;

const keyed = (url: string, base = ROOT) => isProwlarrDownloadUrl(url, base, 'newznab');

describe('parseServerType', () => {
  it('reads only the exact value newznab as a Newznab server', () => {
    expect(parseServerType('newznab')).toBe('newznab');
    for (const value of [null, undefined, '', 'Newznab', 'NEWZNAB', ' newznab', 'prowlarr', 'garbage', 1]) {
      expect(parseServerType(value)).toBe('prowlarr');
    }
  });
});

describe('Newznab API path and links', () => {
  it('adds /api to the base path unless it already ends in /api (any case)', () => {
    expect(newznabApiUrl(ROOT)).toBe('http://hydra.test:5076/api');
    expect(newznabApiUrl(SUBPATH)).toBe('http://hydra.test:5076/hydra/api');
    expect(newznabApiUrl(API_BASE)).toBe('https://nzb.test/api');
    expect(newznabApiUrl(parseProwlarrBase('http://nzb.test/API/')!)).toBe('http://nzb.test/API');
  });

  it('builds links without the configured credentials and percent-encodes the id', () => {
    expect(newznabGetLink(WITH_CREDS, 'a b&c')).toBe('http://hydra.test:5076/api?t=get&id=a%20b%26c');
    expect(newznabGetLink(WITH_CREDS, '-123', { withCredentials: true })).toBe('http://u:p@hydra.test:5076/api?t=get&id=-123');
  });

  it('refuses a configured URL with a query or a fragment, and anything but http(s)', () => {
    expect(indexerUrlProblem('http://hydra.test:5076')).toBeNull();
    expect(indexerUrlProblem('http://hydra.test:5076/?x=1')).toMatch(/query/);
    expect(indexerUrlProblem('http://hydra.test:5076/#f')).toMatch(/fragment/);
    expect(indexerUrlProblem('http://hydra.test:5076/?')).toMatch(/query/);
    expect(indexerUrlProblem('ftp://hydra.test')).toMatch(/http/);
  });
});

describe('the key goes only with a t=get link on the configured Newznab server', () => {
  it('accepts the canonical link at the root, under a base path and at an /api base', () => {
    expect(keyed('http://hydra.test:5076/api?t=get&id=abc')).toBe(true);
    expect(keyed('http://hydra.test:5076/hydra/api?t=get&id=abc', SUBPATH)).toBe(true);
    expect(keyed('https://nzb.test/api?t=get&id=abc', API_BASE)).toBe(true);
    expect(keyed('http://HYDRA.test:5076/API?id=abc&t=get')).toBe(true);
  });

  it('is not sent to another host, port or scheme', () => {
    expect(keyed('http://other.test:5076/api?t=get&id=abc')).toBe(false);
    expect(keyed('http://hydra.test:5077/api?t=get&id=abc')).toBe(false);
    expect(keyed('https://hydra.test:5076/api?t=get&id=abc')).toBe(false);
    expect(keyed('http://nzb.test/api?t=get&id=abc', API_BASE)).toBe(false);
  });

  it('needs the configured credentials exactly', () => {
    expect(keyed('http://u:p@hydra.test:5076/api?t=get&id=abc')).toBe(false);
    expect(keyed('http://hydra.test:5076/api?t=get&id=abc', WITH_CREDS)).toBe(false);
    expect(keyed('http://u:other@hydra.test:5076/api?t=get&id=abc', WITH_CREDS)).toBe(false);
    expect(keyed('http://u:p@hydra.test:5076/api?t=get&id=abc', WITH_CREDS)).toBe(true);
  });

  it('is not sent on any other path', () => {
    for (const path of ['/api/', '/apix', '/x/api', '/api/api', '/', '/1/download']) {
      expect(keyed(`http://hydra.test:5076${path}?t=get&id=abc`)).toBe(false);
    }
    expect(keyed('https://nzb.test/api/api?t=get&id=abc', API_BASE)).toBe(false);
  });

  it('needs a query of exactly one t=get and one non-empty id', () => {
    for (const query of [
      't=search&id=abc', 't=GET&id=abc', 'T=get&id=abc', 't=get', 't=get&id=', 'id=abc',
      't=get&t=get&id=abc', 't=get&id=abc&id=def', 't=get&id=abc&o=xml', 't=get&id=abc&apikey=key-123',
    ]) {
      expect(keyed(`http://hydra.test:5076/api?${query}`), query).toBe(false);
    }
    expect(keyed('http://hydra.test:5076/api?t=get&id=abc#frag')).toBe(false);
  });

  it('is never sent with a t=get link on a Prowlarr install', () => {
    expect(isProwlarrDownloadUrl('http://hydra.test:5076/api?t=get&id=abc', ROOT)).toBe(false);
    expect(isProwlarrDownloadUrl('http://hydra.test:5076/api?t=get&id=abc', ROOT, 'prowlarr')).toBe(false);
  });

  it('is never sent with a Prowlarr download link on a Newznab install', () => {
    expect(keyed('http://hydra.test:5076/1/download?link=abc')).toBe(false);
    expect(isProwlarrDownloadUrl('http://hydra.test:5076/1/download?link=abc', ROOT, 'prowlarr')).toBe(true);
    expect(isNewznabGetUrl('http://hydra.test:5076/api?t=get&id=abc', null)).toBe(false);
  });
});

describe('selection guard mapping on a Newznab install', () => {
  const guard = (url: string, base = ROOT, withCredentials = false) =>
    toConfiguredProwlarrUrl(url, base, { serverType: 'newznab', withCredentials });

  it('rebuilds an accepted link canonically, without credentials unless asked', () => {
    expect(guard('http://HYDRA.test:5076/api?id=a%20b&t=get')).toBe('http://hydra.test:5076/api?t=get&id=a%20b');
    expect(guard('http://u:p@hydra.test:5076/api?t=get&id=abc', WITH_CREDS)).toBe('http://hydra.test:5076/api?t=get&id=abc');
    expect(guard('http://hydra.test:5076/api?t=get&id=abc', WITH_CREDS, true)).toBe('http://u:p@hydra.test:5076/api?t=get&id=abc');
  });

  it('refuses other hosts, ports, schemes, paths, queries and Prowlarr proxy links', () => {
    for (const url of [
      'http://other.test:5076/api?t=get&id=abc',
      'http://hydra.test:9999/api?t=get&id=abc',
      'https://hydra.test:5076/api?t=get&id=abc',
      'http://hydra.test:5076/apix?t=get&id=abc',
      'http://hydra.test:5076/api?t=get&id=abc&apikey=key-123',
      'http://hydra.test:5076/1/download?link=abc',
      'http://proxy.test/prowlarr/1/download?link=abc',
      'magnet:?xt=urn:btih:abc',
    ]) {
      expect(guard(url), url).toBeNull();
    }
  });

  it('keeps the Prowlarr mapping unchanged on a Prowlarr install', () => {
    expect(toConfiguredProwlarrUrl('http://hydra.test:5076/api?t=get&id=abc', ROOT)).toBeNull();
    expect(toConfiguredProwlarrUrl('http://hydra.test:5076/1/download?link=x', ROOT)).toBe('http://hydra.test:5076/1/download?link=x');
  });
});

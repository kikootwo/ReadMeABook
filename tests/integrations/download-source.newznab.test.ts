/**
 * Component: Download Source Fetcher on a Newznab install (key per hop)
 * Documentation: documentation/phase3/download-clients.md
 */

import { Agent as HttpsAgent } from 'node:https';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const axiosMock = vi.hoisted(() => ({
  get: vi.fn(),
  isAxiosError: (error: unknown) => !!(error as { isAxiosError?: boolean } | null)?.isAxiosError,
}));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
vi.mock('@/lib/utils/logger', () => {
  const noop = () => undefined;
  return { RMABLogger: { create: () => ({ info: noop, debug: noop, warn: noop, error: noop }) } };
});

import { fetchDownloadSource, type SourceAuth } from '@/lib/integrations/download-source';

const KEY = 'key-123';
const NZB = Buffer.from('<?xml version="1.0"?><nzb></nzb>');

/** Each URL answers a redirect (string location) or the NZB */
function routes(map: Record<string, string | 'nzb'>) {
  axiosMock.get.mockImplementation(async (url: string) => {
    const path = url.replace(/[?&]apikey=[^&#]*/, '').replace(/\?$/, '');
    const target = map[path];
    if (target === 'nzb') return { data: NZB, headers: {} };
    if (typeof target === 'string') {
      throw Object.assign(new Error('redirect'), { isAxiosError: true, response: { status: 302, headers: { location: target } } });
    }
    throw new Error(`unexpected request ${path}`);
  });
}

const calls = () =>
  axiosMock.get.mock.calls.map(([url, options]) => ({
    url: url as string,
    keyed: (url as string).includes(KEY) || JSON.stringify(options.headers).includes(KEY),
    agent: options.httpsAgent,
  }));

const fetchNzb = (url: string, serverType: SourceAuth['serverType'], base = 'http://hydra.test:5076', httpsAgent?: HttpsAgent) =>
  fetchDownloadSource(url, { sourceAuth: { prowlarrBaseUrl: base, apiKey: KEY, serverType }, allowMagnet: false, timeoutMs: 5000, httpsAgent });

describe('fetchDownloadSource (Newznab install)', () => {
  beforeEach(() => {
    axiosMock.get.mockReset();
  });

  it('keys the configured t=get link with the apikey param only, never a header', async () => {
    routes({ 'http://hydra.test:5076/api?t=get&id=abc': 'nzb' });
    await fetchNzb('http://hydra.test:5076/api?t=get&id=abc', 'newznab');
    const [url, options] = axiosMock.get.mock.calls[0];
    expect(url).toBe(`http://hydra.test:5076/api?t=get&id=abc&apikey=${KEY}`);
    expect(options.headers['X-Api-Key']).toBeUndefined();
    expect(JSON.stringify(options.headers)).not.toContain(KEY);
    expect(options.maxRedirects).toBe(0);
  });

  it('keeps the param and the header for a Prowlarr download link on a Prowlarr install', async () => {
    routes({ 'http://prowlarr.test:9696/1/download?link=abc': 'nzb' });
    await fetchNzb('http://prowlarr.test:9696/1/download?link=abc', 'prowlarr', 'http://prowlarr.test:9696');
    const [url, options] = axiosMock.get.mock.calls[0];
    expect(url).toBe(`http://prowlarr.test:9696/1/download?link=abc&apikey=${KEY}`);
    expect(options.headers['X-Api-Key']).toBe(KEY);
  });

  it('does not send the key to another host after a redirect, nor the relaxed TLS agent', async () => {
    const agent = new HttpsAgent({ rejectUnauthorized: false });
    routes({
      'https://hydra.test/api?t=get&id=abc': 'https://cdn.test/file.nzb?x=1',
      'https://cdn.test/file.nzb?x=1': 'nzb',
    });
    await fetchNzb('https://hydra.test/api?t=get&id=abc', 'newznab', 'https://hydra.test', agent);
    const [first, second] = calls();
    expect(first).toMatchObject({ keyed: true, agent });
    expect(second).toEqual({ url: 'https://cdn.test/file.nzb?x=1', keyed: false, agent: undefined });
  });

  it('does not send the key on another path of the same host after a redirect', async () => {
    routes({
      'http://hydra.test:5076/api?t=get&id=abc': '/getnzb/abc.nzb',
      'http://hydra.test:5076/getnzb/abc.nzb': 'nzb',
    });
    await fetchNzb('http://hydra.test:5076/api?t=get&id=abc', 'newznab');
    expect(calls().map((c) => c.keyed)).toEqual([true, false]);
  });

  it('keys a relative redirect that lands on a valid t=get link', async () => {
    routes({
      'http://hydra.test:5076/api?t=get&id=abc': '/api?t=get&id=def',
      'http://hydra.test:5076/api?t=get&id=def': 'nzb',
    });
    await fetchNzb('http://hydra.test:5076/api?t=get&id=abc', 'newznab');
    expect(calls().map((c) => c.keyed)).toEqual([true, true]);
  });

  it('never keys a t=get link on a Prowlarr install', async () => {
    routes({ 'http://hydra.test:5076/api?t=get&id=abc': 'nzb' });
    await fetchNzb('http://hydra.test:5076/api?t=get&id=abc', 'prowlarr');
    await fetchNzb('http://hydra.test:5076/api?t=get&id=abc', undefined);
    expect(calls().map((c) => c.keyed)).toEqual([false, false]);
  });

  it('never keys a Prowlarr download link on a Newznab install', async () => {
    routes({ 'http://hydra.test:5076/1/download?link=abc': 'nzb' });
    await fetchNzb('http://hydra.test:5076/1/download?link=abc', 'newznab');
    expect(calls()[0].keyed).toBe(false);
  });
});

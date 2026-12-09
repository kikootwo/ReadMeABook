/**
 * Component: Prowlarr RSS golden test (output pinned to the parser before it moved)
 * Documentation: documentation/phase3/prowlarr.md
 */

import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProwlarrService } from '@/lib/integrations/prowlarr.service';
import { GOLDEN_FEEDS } from '../fixtures/prowlarr-rss-golden';

const axiosMock = vi.hoisted(() => ({
  create: vi.fn(() => ({ get: vi.fn(), interceptors: { request: { use: vi.fn() } } })),
  get: vi.fn(),
  isAxiosError: () => false,
}));

vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));

const GOLDEN_FILE = path.join(__dirname, '..', 'fixtures', 'prowlarr-rss-golden.json');

async function feedOutput(xml: string, indexerId: number): Promise<unknown> {
  axiosMock.get.mockResolvedValueOnce({ data: xml });
  const results = await new ProwlarrService('http://prowlarr.test:9696', 'key-123').getRssFeed(indexerId);
  // JSON round trip: Dates become ISO strings, undefined fields drop out
  return JSON.parse(JSON.stringify(results));
}

async function allOutputs(): Promise<Record<string, unknown>> {
  return {
    multi: await feedOutput(GOLDEN_FEEDS.multi, 5),
    single: await feedOutput(GOLDEN_FEEDS.single, 9),
    error: await feedOutput(GOLDEN_FEEDS.error, 5),
    html: await feedOutput(GOLDEN_FEEDS.html, 5),
  };
}

describe('Prowlarr RSS golden output', () => {
  beforeEach(() => {
    axiosMock.get.mockReset();
  });

  it('returns exactly the captured results for every golden feed', async () => {
    const outputs = await allOutputs();
    if (process.env.GOLDEN_CAPTURE) {
      writeFileSync(GOLDEN_FILE, `${JSON.stringify(outputs, null, 2)}\n`);
      return;
    }
    expect(outputs).toEqual(JSON.parse(readFileSync(GOLDEN_FILE, 'utf8')));
  });

  it('sends the RSS request to the indexer path with the key as a query parameter', async () => {
    axiosMock.get.mockResolvedValueOnce({ data: GOLDEN_FEEDS.single });
    await new ProwlarrService('http://prowlarr.test:9696/', 'key-123').getRssFeed(9);
    const [url, options] = axiosMock.get.mock.calls[0];
    expect(url).toBe('http://prowlarr.test:9696/9/api');
    expect(options.params).toEqual({ apikey: 'key-123', t: 'search', cat: '3030', limit: 100, extended: 1 });
  });
});

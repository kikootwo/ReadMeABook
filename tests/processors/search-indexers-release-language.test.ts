/**
 * Component: Automatic audiobook language filtering (#227)
 * Documentation: documentation/phase3/release-language.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';
import { createJobQueueMock } from '../helpers/job-queue';
import { defaultReleaseLanguage, RELEASE_LANGUAGE_KEY } from '@/lib/utils/release-language-settings';

const db = createPrismaMock();
const queue = createJobQueueMock();
const config = { get: vi.fn(), getAudibleRegion: vi.fn() };
const searchWithVariations = vi.fn();
vi.mock('@/lib/db', () => ({ prisma: db }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => config }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => queue }));
vi.mock('@/lib/integrations/prowlarr.service', () => ({ getProwlarrService: () => ({ searchWithVariations }) }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => ({ getRuntime: async () => 500 }) }));

const release = (guid: string, marker: string, seeders: number) => ({
  guid, title: 'Frank Herbert - Dune ' + marker + ' [M4B]', indexer: 'Test', indexerId: 1,
  size: 500 * 1024 ** 2, seeders, publishDate: new Date(), protocol: 'torrent',
  downloadUrl: 'https://example.invalid/' + guid,
});
const german = release('de', 'Unge k rzt', 500);
const english = release('en', 'Unabridged', 8);
const unknown = release('unknown', 'iNT', 3);

async function run(results: typeof german[], enabled = true, clientFailures = 0, allowUnknown = true) {
  config.get.mockImplementation(async key => {
    if (key === 'prowlarr_indexers') return JSON.stringify([{ id: 1, name: 'Test', protocol: 'torrent', categories: [3030] }]);
    if (key === RELEASE_LANGUAGE_KEY) return JSON.stringify({ ...defaultReleaseLanguage, enabled, mode: 'strict', allowUnknown });
    return null;
  });
  searchWithVariations.mockResolvedValue(results);
  const { processSearchIndexers } = await import('@/lib/processors/search-indexers.processor');
  return processSearchIndexers({
    audiobook: { id: 'a1', title: 'Dune', author: 'Frank Herbert', asin: 'B0DUNE0001' },
    requestId: 'r1', jobId: 'j1', clientFailures,
  });
}

describe('automatic release language policy', () => {
  beforeEach(() => {
    db.request.updateMany.mockResolvedValue({ count: 1 });
    db.blockedRelease.findMany.mockResolvedValue([]);
    config.getAudibleRegion.mockResolvedValue('us');
  });

  it('keeps the original winner while disabled', async () => {
    await run([english, { ...unknown, seeders: 500 }], false);
    expect(queue.addDownloadJob.mock.calls[0][2].guid).toBe('unknown');
  });

  it('promotes a qualifying system-language match before the 100-result limit', async () => {
    const batch = Array.from({ length: 101 }, (_, i) => ({ ...unknown, guid: 'u' + i, seeders: 500 }));
    await run([...batch, english]);
    const [, , best, alternatives] = queue.addDownloadJob.mock.calls[0];
    expect(best.guid).toBe('en');
    expect(alternatives).toHaveLength(99);
  });

  it.each([null, 'de'])('selects the best unknown when no eligible match remains (override %s)', async preferredLanguage => {
    db.request.findUnique.mockResolvedValueOnce({ preferredLanguage });
    const mismatch = preferredLanguage ? english : german;
    const tooSmall = { ...(preferredLanguage ? german : english), size: 1024 };
    await run([mismatch, unknown, tooSmall, release('best-unknown', '2004', 500)]);
    const [, , best, alternatives] = queue.addDownloadJob.mock.calls[0];
    expect(best.guid).toBe('best-unknown');
    expect(alternatives.map((row: { guid: string }) => row.guid)).toEqual(['unknown']);
  });

  it('respects an administrator who disallows unknown fallbacks', async () => {
    await run([unknown, german], true, 0, false);
    expect(queue.addDownloadJob).not.toHaveBeenCalled();
  });

  it.each([
    german, release('de-unabridged', '[German] [Unabridged]', 500),
    release('dk', 'AUDiOBOOK-WEB-DK-2019-CRAViNGS iNT', 10),
  ])(
    'waits for a future search when the only result is $guid', async candidate => {
      await run([candidate]);
      expect(queue.addDownloadJob).not.toHaveBeenCalled();
      expect(db.request.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: 'awaiting_search', errorMessage: expect.stringContaining('language filter') }),
      }));
      expect(db.blockedRelease.create).not.toHaveBeenCalled();
    }
  );

  it.each([0, 1])('filters before truncation and alternate selection with %i prior failures', async failures => {
    const batch = Array.from({ length: 101 }, (_, i) => ({ ...german, guid: 'de' + i }));
    await run([...batch, english, unknown, release('fr', 'Français', 2), release('de-mixed', '[German] [Unabridged]', 500)], true, failures);
    expect(queue.addDownloadJob).toHaveBeenCalledTimes(1);
    const [, , best, alternatives] = queue.addDownloadJob.mock.calls[0];
    expect([best, ...alternatives].map(row => row.guid).sort()).toEqual(['en', 'unknown']);
  });

  it.each([0, 1])('prefers the request language and filters the whole fallback list after %i failures', async failures => {
    db.request.findUnique.mockResolvedValueOnce({ preferredLanguage: 'de' });
    await run([english, { ...unknown, seeders: 500 }, { ...german, seeders: 2 }], true, failures);
    const [, , best, alternatives] = queue.addDownloadJob.mock.calls[0];
    expect(best.guid).toBe('de');
    expect(alternatives.map((row: { guid: string }) => row.guid)).toEqual(['unknown']);
  });

  it('uses the stored preference even on a later search with a custom title', async () => {
    db.request.findUnique.mockResolvedValueOnce({ preferredLanguage: 'de', customSearchTerms: 'Dune' });
    await run([english]);
    expect(queue.addDownloadJob).not.toHaveBeenCalled();
    expect(db.request.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'awaiting_search' }),
    }));
  });

  it('does not activate a stored override while the administrator has disabled filtering', async () => {
    db.request.findUnique.mockResolvedValueOnce({ preferredLanguage: 'de' });
    await run([english], false);
    expect(queue.addDownloadJob.mock.calls[0][2].guid).toBe('en');
  });

  it('lets a manual pick or cancellation win during automatic search', async () => {
    db.request.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await run([german, english]);
    expect(queue.addDownloadJob).not.toHaveBeenCalled();
  });
});

/**
 * Component: E2E Series Pack Spec
 * Documentation: documentation/features/series-pack-download.md
 *
 * Verifies the full series-pack flow end-to-end against fake-arr + real ABS:
 *   1. POST /api/series/[asin]/search-packs returns the pack ranked #1 with range 1-3
 *   2. POST /api/series/[asin]/download-pack adds ONLY 1 torrent to fake qBittorrent
 *      and creates 3 child Requests sharing the torrent hash
 *   3. monitor_series_pack -> split_series_pack -> 3x organize_files
 *   4. All 3 books reach downloaded/available in RMAB and appear in ABS
 *   5. Deleting 1 child request preserves the shared torrent in qBittorrent (shared-torrent hold)
 */

import { test, expect } from '@playwright/test';
import { fakeArr, waitFor, writeEvidence, Rmab, Abs, authState } from '../lib/harness';

const SERIES_ASIN = 'B09SERIES01';
const SERIES_TITLE = 'Andy Weir Space Trilogy';

test('series-pack: single pack download splits into 3 books, organizes all, and holds shared torrent', async () => {
  await fakeArr.scenario('series-pack');
  const books = await fakeArr.books();
  const rmab = await Rmab.loginAdmin();

  const seriesBooks = [
    { ...books.phm, seriesPart: '1' },
    { ...books.martian, seriesPart: '2' },
    { ...books.artemis, seriesPart: '3' },
  ];

  // 1. Search for series packs
  const searchRes = await rmab.post<{ results: any[]; totalFound: number }>(
    `/api/series/${SERIES_ASIN}/search-packs`,
    {
      seriesTitle: SERIES_TITLE,
      author: books.phm.author,
      bookCount: 3,
      requestedParts: [1, 2, 3],
    }
  );
  writeEvidence('series-pack/search-results.json', searchRes);
  expect(searchRes.results.length).toBeGreaterThanOrEqual(1);
  const topPack = searchRes.results[0];
  expect(topPack.title).toContain('Books 1-3');
  expect(topPack.isLikelyPack).toBe(true);
  expect(topPack.detectedRange).toEqual({ start: 1, end: 3 });

  // 2. Start series pack download
  const downloadRes = await rmab.post<{
    seriesDownloadId: string;
    status: string;
    createdRequestIds: string[];
  }>(`/api/series/${SERIES_ASIN}/download-pack`, {
    seriesTitle: SERIES_TITLE,
    author: books.phm.author,
    fallbackToSingle: true,
    selectedBooks: seriesBooks.map((b) => ({
      asin: b.asin,
      title: b.title,
      author: b.author,
      narrator: b.narrator,
      seriesPart: b.seriesPart,
    })),
    allSeriesBooks: seriesBooks.map((b) => ({
      asin: b.asin,
      title: b.title,
      author: b.author,
      seriesPart: b.seriesPart,
    })),
    torrent: topPack,
  });
  writeEvidence('series-pack/download-started.json', downloadRes);
  expect(downloadRes.createdRequestIds).toHaveLength(3);

  // 3. Verify only 1 torrent was added to fake qBittorrent
  await waitFor(
    'single qBittorrent add of pack-full',
    async () => {
      const adds = (await fakeArr.requests()).filter(
        (r) => r.service === 'qbit' && r.path === '/api/v2/torrents/add'
      );
      return adds.length >= 1 ? adds : null;
    },
    { timeoutMs: 120_000 }
  );

  // 4. Wait for SeriesDownload to complete splitting and all 3 child requests to organize
  const completedPack = await waitFor(
    'series pack split completed and all 3 requests organized',
    async () => {
      const status = await rmab.get<{
        status: string;
        requests: Array<{ id: string; status: string; audiobook: { audibleAsin: string } }>;
        splitSummary: any;
      }>(`/api/series-downloads/${downloadRes.seriesDownloadId}`);
      if (status.status !== 'completed') return null;
      const allDone = status.requests.length === 3
        && status.requests.every((r) => ['downloaded', 'available'].includes(r.status));
      return allDone ? status : null;
    },
    { timeoutMs: 300_000, intervalMs: 3_000 }
  );
  writeEvidence('series-pack/completed-pack.json', completedPack);
  expect(completedPack.splitSummary?.matched).toHaveLength(3);

  // Confirm only 1 torrent was ever added to qBittorrent
  const allAdds = (await fakeArr.requests()).filter(
    (r) => r.service === 'qbit' && r.path === '/api/v2/torrents/add'
  );
  expect(allAdds).toHaveLength(1);

  // 5. Confirm real ABS sees all 3 books
  const abs = await Abs.login();
  const libraryId = authState().absLibraryId;
  await waitFor(
    'ABS has all 3 organized books',
    async () => {
      const items = await abs.libraryItems(libraryId);
      const titles = new Set(items.map((i: any) => i.media?.metadata?.title));
      return seriesBooks.every((b) => titles.has(b.title)) ? items : null;
    },
    { timeoutMs: 180_000, intervalMs: 5_000 }
  );

  // 6. Delete 1 child request and assert qBittorrent torrent was NOT deleted (shared-torrent hold)
  const firstRequestId = downloadRes.createdRequestIds[0];
  const deleteRes = await rmab.raw('DELETE', `/api/admin/requests/${firstRequestId}`);
  expect(deleteRes.ok).toBe(true);
  const deleteCalls = (await fakeArr.requests()).filter(
    (r) => r.service === 'qbit' && r.path === '/api/v2/torrents/delete'
  );
  expect(deleteCalls).toHaveLength(0);
});

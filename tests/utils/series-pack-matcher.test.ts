import { describe, it, expect } from 'vitest';
import {
  matchGroupsToSeriesBooks,
  parseSeriesPosition,
  type SeriesTargetBook,
} from '@/lib/utils/series-pack-matcher';
import type { DiscoveredAudiobook } from '@/lib/utils/bulk-import-scanner';

function makeGroup(overrides: Partial<DiscoveredAudiobook>): DiscoveredAudiobook {
  return {
    folderPath: '/downloads/pack/book',
    folderName: 'book',
    relativePath: 'book',
    audioFileCount: 1,
    totalSizeBytes: 1000,
    metadata: {},
    searchTerm: 'book',
    metadataSource: 'folder_name',
    audioFiles: ['audio.m4b'],
    groupingKey: 'k',
    ...overrides,
  };
}

describe('series-pack-matcher', () => {
  describe('parseSeriesPosition', () => {
    it('extracts numeric positions from common formats', () => {
      expect(parseSeriesPosition('1')).toBe(1);
      expect(parseSeriesPosition('03')).toBe(3);
      expect(parseSeriesPosition('2.5')).toBe(2.5);
      expect(parseSeriesPosition('Book 4')).toBe(4);
      expect(parseSeriesPosition('Vol. 2')).toBe(2);
      expect(parseSeriesPosition('#7')).toBe(7);
      expect(parseSeriesPosition('01 - Sorcerers Stone')).toBe(1);
      expect(parseSeriesPosition('Prequel')).toBeNull();
    });
  });

  describe('matchGroupsToSeriesBooks', () => {
    const harryPotterBooks: SeriesTargetBook[] = [
      {
        requestId: 'req-1',
        audiobookId: 'ab-1',
        asin: 'B017V4IM1G',
        title: "Harry Potter and the Sorcerer's Stone",
        seriesPart: '1',
        requested: true,
      },
      {
        requestId: 'req-2',
        audiobookId: 'ab-2',
        asin: 'B017V4IWVG',
        title: 'Harry Potter and the Chamber of Secrets',
        seriesPart: '2',
        requested: true,
      },
      {
        requestId: 'req-3',
        audiobookId: 'ab-3',
        asin: 'B017V4JA2Q',
        title: 'Harry Potter and the Prisoner of Azkaban',
        seriesPart: '3',
        requested: true,
      },
    ];

    it('matches by direct ASIN with confidence 1.0', () => {
      const groups = [
        makeGroup({ folderName: 'Mystery Folder [B017V4IWVG]', extractedAsin: 'B017V4IWVG' }),
      ];
      const res = matchGroupsToSeriesBooks(groups, harryPotterBooks, {
        seriesTitle: 'Harry Potter',
      });
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0].book.asin).toBe('B017V4IWVG');
      expect(res.matched[0].confidence).toBe(1.0);
      expect(res.matched[0].reason).toBe('exact_asin');
    });

    it('matches UK/US title variant via unique series position', () => {
      const groups = [
        makeGroup({ folderName: "01 - Harry Potter and the Philosopher's Stone" }),
        makeGroup({ folderName: '02 - Chamber of Secrets' }),
        makeGroup({ folderName: '03 - Prisoner of Azkaban' }),
      ];
      const res = matchGroupsToSeriesBooks(groups, harryPotterBooks, {
        seriesTitle: 'Harry Potter',
      });
      expect(res.matched).toHaveLength(3);
      expect(res.matched.map((m) => m.book.asin).sort()).toEqual(
        harryPotterBooks.map((b) => b.asin).sort()
      );
      expect(res.missingRequestedBooks).toHaveLength(0);
      expect(res.unmatchedGroups).toHaveLength(0);
    });

    it('skips already-owned books cleanly without mis-assigning them to missing books', () => {
      const books: SeriesTargetBook[] = [
        { ...harryPotterBooks[0], requested: false }, // already owned!
        { ...harryPotterBooks[1], requested: true },
        { ...harryPotterBooks[2], requested: true },
      ];
      const groups = [
        makeGroup({ folderName: "01 - Sorcerer's Stone" }),
        makeGroup({ folderName: '02 - Chamber of Secrets' }),
      ];

      const res = matchGroupsToSeriesBooks(groups, books, { seriesTitle: 'Harry Potter' });
      expect(res.skippedNotRequested).toHaveLength(1);
      expect(res.skippedNotRequested[0].book.asin).toBe('B017V4IM1G');
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0].book.asin).toBe('B017V4IWVG');
      expect(res.missingRequestedBooks).toHaveLength(1);
      expect(res.missingRequestedBooks[0].asin).toBe('B017V4JA2Q');
    });

    it('leaves unrecognized bonus folders in unmatchedGroups', () => {
      const groups = [
        makeGroup({ folderName: '02 - Chamber of Secrets' }),
        makeGroup({ folderName: 'Bonus Interviews and Soundtrack' }),
      ];
      const res = matchGroupsToSeriesBooks(groups, harryPotterBooks, {
        seriesTitle: 'Harry Potter',
      });
      expect(res.matched).toHaveLength(1);
      expect(res.unmatchedGroups).toHaveLength(1);
      expect(res.unmatchedGroups[0].folderName).toBe('Bonus Interviews and Soundtrack');
    });
  });
});

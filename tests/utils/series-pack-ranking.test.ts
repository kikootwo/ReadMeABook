import { describe, it, expect } from 'vitest';
import {
  detectSingleVolumeOnly,
  hasPackKeyword,
  parsePackRange,
  rankSeriesPacks,
} from '@/lib/utils/series-pack-ranking';
import type { TorrentResult } from '@/lib/utils/ranking-algorithm';

function makeResult(overrides: Partial<TorrentResult> = {}): TorrentResult {
  return {
    indexer: 'MAM',
    indexerId: 1,
    title: 'Harry Potter Complete Series Books 1-7 by J.K. Rowling [M4B]',
    size: 5 * 1024 * 1024 * 1024, // 5 GB
    seeders: 50,
    leechers: 2,
    publishDate: new Date('2025-01-15T00:00:00Z'),
    downloadUrl: 'http://prowlarr:9696/1/download?link=abc',
    guid: 'guid-1',
    format: 'M4B',
    hasChapters: true,
    protocol: 'torrent',
    ...overrides,
  };
}

describe('series-pack-ranking', () => {
  describe('parsePackRange', () => {
    it('parses explicit volume ranges', () => {
      expect(parsePackRange('Harry Potter Books 1-7 [M4B]')).toEqual({ start: 1, end: 7 });
      expect(parsePackRange('Mistborn Vols. 1 - 3 Complete')).toEqual({ start: 1, end: 3 });
      expect(parsePackRange('Dune Series Book 1 to 6')).toEqual({ start: 1, end: 6 });
    });

    it('parses bracketed and bare ranges', () => {
      expect(parsePackRange('Harry Potter (01-07) Stephen Fry')).toEqual({ start: 1, end: 7 });
      expect(parsePackRange('The Expanse [1-9] Complete')).toEqual({ start: 1, end: 9 });
    });

    it('ignores 4-digit years, dates, and bitrates', () => {
      expect(parsePackRange('Harry Potter (2015-2023) Complete')).toBeNull();
      expect(parsePackRange('Series Release 2020-05-01 64-128 kbps')).toBeNull();
    });
  });

  describe('hasPackKeyword & detectSingleVolumeOnly', () => {
    it('identifies pack keywords', () => {
      expect(hasPackKeyword('Mistborn Complete Trilogy')).toBe(true);
      expect(hasPackKeyword('Harry Potter Collection')).toBe(true);
      expect(hasPackKeyword('Harry Potter and the Chamber of Secrets')).toBe(false);
    });

    it('identifies single-volume releases without pack signals', () => {
      expect(detectSingleVolumeOnly('Harry Potter Book 1 - Sorcerer Stone')).toBe(true);
      expect(detectSingleVolumeOnly('Harry Potter #3 Prisoner of Azkaban')).toBe(true);
      expect(detectSingleVolumeOnly('Harry Potter Books 1-7 Complete')).toBe(false);
    });
  });

  describe('rankSeriesPacks', () => {
    it('ranks full matching pack above partial pack and single book', () => {
      const results = [
        makeResult({
          guid: 'single',
          title: 'Harry Potter Book 1 by J.K. Rowling [M4B]',
          size: 400 * 1024 * 1024,
        }),
        makeResult({
          guid: 'partial',
          title: 'Harry Potter Books 1-3 by J.K. Rowling [M4B]',
          size: 1500 * 1024 * 1024,
        }),
        makeResult({
          guid: 'full',
          title: 'Harry Potter Complete Series Books 1-7 by J.K. Rowling [M4B]',
          size: 5000 * 1024 * 1024,
        }),
      ];

      const ranked = rankSeriesPacks(results, {
        seriesTitle: 'Harry Potter',
        author: 'J.K. Rowling',
        requestedParts: [1, 2, 3, 4, 5, 6, 7],
        totalDurationMinutes: 7000,
      });

      expect(ranked.map((r) => r.guid)).toEqual(['full', 'partial', 'single']);
      expect(ranked[0].isLikelyPack).toBe(true);
      expect(ranked[0].detectedRange).toEqual({ start: 1, end: 7 });
      expect(ranked[0].estimatedCoverageNote).toContain('7/7');
      expect(ranked[2].isLikelyPack).toBe(false);
    });

    it('filters releases under 20 MB', () => {
      const results = [
        makeResult({ guid: 'tiny', size: 5 * 1024 * 1024 }),
        makeResult({ guid: 'ok', size: 200 * 1024 * 1024 }),
      ];
      const ranked = rankSeriesPacks(results, {
        seriesTitle: 'Harry Potter',
        author: 'J.K. Rowling',
      });
      expect(ranked).toHaveLength(1);
      expect(ranked[0].guid).toBe('ok');
    });

    it('penalizes Audible DRM releases and notes it', () => {
      const results = [
        makeResult({ guid: 'drm', title: 'Harry Potter Books 1-7 by J.K. Rowling [AAX]' }),
        makeResult({ guid: 'clean', title: 'Harry Potter Books 1-7 by J.K. Rowling [M4B]' }),
      ];
      const ranked = rankSeriesPacks(results, {
        seriesTitle: 'Harry Potter',
        author: 'J.K. Rowling',
      });
      expect(ranked[0].guid).toBe('clean');
      const drmRow = ranked.find((r) => r.guid === 'drm')!;
      expect(drmRow.breakdown.notes.some((n) => n.includes('DRM'))).toBe(true);
      expect(drmRow.score).toBeLessThan(ranked[0].score);
    });

    it('applies indexer priority and flag bonuses', () => {
      const ranked = rankSeriesPacks(
        [makeResult({ flags: ['Freeleech'] })],
        { seriesTitle: 'Harry Potter', author: 'J.K. Rowling' },
        {
          indexerPriorities: new Map([[1, 20]]),
          flagConfigs: [{ name: 'freeleech', modifier: 50 }],
        }
      );
      expect(ranked[0].bonusPoints).toBeGreaterThan(0);
      expect(ranked[0].finalScore).toBeGreaterThan(ranked[0].score);
    });
  });
});

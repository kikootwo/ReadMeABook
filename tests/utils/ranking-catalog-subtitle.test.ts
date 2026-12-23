/**
 * Component: Ranking, catalog subtitle
 * Documentation: documentation/phase3/ranking-algorithm.md
 */

import { describe, expect, it } from 'vitest';
import { getRankingAlgorithm } from '@/lib/utils/ranking-algorithm';

const matchScore = (release: string, subtitle?: string) =>
  getRankingAlgorithm().rankTorrents(
    [{ indexer: 'I', indexerId: 1, title: release, size: 314 * 1024 * 1024, seeders: 16, leechers: 0, publishDate: new Date('2024-06-01'), downloadUrl: 'x', guid: release, format: 'M4B' }],
    { title: 'Pox Romana', subtitle, author: 'Colin Elliott', durationMinutes: 659 },
  )[0]!.breakdown.matchScore;

describe('catalog subtitle in ranking', () => {
  const subtitle = 'The Plague That Shook the Roman World';
  const release = `Pox Romana: ${subtitle} by Colin Elliott [ENG / M4B]`;

  it('gives the full match score when the release carries the catalog subtitle', () => {
    expect(matchScore(release, subtitle)).toBe(60);
    expect(matchScore(release)).toBeLessThan(30);
  });

  it('gives no credit for another subtitle', () => {
    const other = 'Pox Romana: Summary and Study Guide by Colin Elliott [ENG / M4B]';
    expect(matchScore(other, subtitle)).toBe(matchScore(other));
  });
});

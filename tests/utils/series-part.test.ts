/**
 * Component: Series Part Label Tests
 * Documentation: documentation/frontend/components.md
 */

import { describe, expect, it } from 'vitest';
import { seriesLine, seriesPartLabel } from '@/lib/utils/series-part';

describe('seriesPartLabel', () => {
  it.each([
    ['1', 'Book 1'],
    ['1.5', 'Book 1.5'],
    ['1,5', 'Book 1,5'],
    [' 12 ', 'Book 12'],
  ])('a bare number %j reads "Book N"', (part, label) => {
    expect(seriesPartLabel(part)).toBe(label);
  });

  it.each(['Book 1', 'Band 3', 'Vol. 1', '1-3', 'Prequel'])('prints %j as stored', (part) => {
    expect(seriesPartLabel(part)).toBe(part);
  });

  it('has no label without a part', () => {
    expect(seriesPartLabel(null)).toBeNull();
    expect(seriesPartLabel('  ')).toBeNull();
  });
});

describe('seriesLine', () => {
  it('joins the series and its part, never "Book Book"', () => {
    expect(seriesLine('Glass Harbor', 'Book 1')).toBe('Glass Harbor, Book 1');
    expect(seriesLine('Starlight', '1.5')).toBe('Starlight, Book 1.5');
    expect(seriesLine('Starlight', '2', ' · ')).toBe('Starlight · Book 2');
  });

  it('is the series alone without a part, and nothing without a series', () => {
    expect(seriesLine('Starlight', null)).toBe('Starlight');
    expect(seriesLine(null, '1')).toBeNull();
  });
});

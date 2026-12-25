/**
 * Component: Series Part Label Tests
 * Documentation: documentation/frontend/components.md
 */

import { describe, expect, it } from 'vitest';
import { seriesLine, seriesPartLabel, sortSeriesBooks } from '@/lib/utils/series-part';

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

describe('sortSeriesBooks', () => {
  it('orders numbered books numerically ascending with Extra items at the bottom', () => {
    const input = [
      { id: '1', seriesPart: '1' },
      { id: 'extra-1', seriesPart: undefined },
      { id: '3.5', seriesPart: '3.5' },
      { id: '2', seriesPart: '2' },
      { id: '10', seriesPart: '10' },
      { id: '3', seriesPart: '3' },
      { id: 'extra-2', seriesPart: null },
      { id: '4', seriesPart: '4' },
      { id: 'extra-3', seriesPart: '' },
    ];

    const sorted = sortSeriesBooks(input);
    expect(sorted.map((b) => b.id)).toEqual([
      '1',
      '2',
      '3',
      '3.5',
      '4',
      '10',
      'extra-1',
      'extra-2',
      'extra-3',
    ]);
    // Does not mutate input
    expect(input[1].id).toBe('extra-1');
  });

  it('places single positions before ranges at the same number and non-numeric labels before Extra', () => {
    const input = [
      { id: 'extra', seriesPart: undefined },
      { id: 'range', seriesPart: '1-3' },
      { id: 'prequel', seriesPart: 'Prequel' },
      { id: 'book-1', seriesPart: 'Book 1' },
      { id: 'comma-dec', seriesPart: '1,5' },
      { id: 'book-2', seriesPart: '2' },
    ];

    expect(sortSeriesBooks(input).map((b) => b.id)).toEqual([
      'book-1',
      'range',
      'comma-dec',
      'book-2',
      'prequel',
      'extra',
    ]);
  });

  it('preserves relative order for ties', () => {
    const input = [
      { id: '2a', seriesPart: '2' },
      { id: '2b', seriesPart: '2.0' },
      { id: 'extra-a', seriesPart: undefined },
      { id: 'extra-b', seriesPart: null },
    ];

    expect(sortSeriesBooks(input).map((b) => b.id)).toEqual(['2a', '2b', 'extra-a', 'extra-b']);
  });
});

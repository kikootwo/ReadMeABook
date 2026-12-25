/**
 * Component: Series Part Label (display)
 * Documentation: documentation/frontend/components.md
 *
 * Audible's series part is free text: usually a bare number ("1", "1.5"), sometimes a label
 * already ("Book 1", "Band 3", "1-3"). A bare number reads "Book N"; anything else prints as stored.
 * Display only: volume matching uses normalizePosition (series-volume.ts), which rewrites labels.
 */

const BARE_NUMBER = /^\d+([.,]\d+)?$/;

/** "Book 1" for "1" or "1.5"; any other part as stored; null when there is none */
export function seriesPartLabel(part?: string | null): string | null {
  const text = (part ?? '').trim();
  if (!text) return null;
  return BARE_NUMBER.test(text) ? `Book ${text}` : text;
}

/** "Series, Book 1" (or the series alone); null when there is no series */
export function seriesLine(series?: string | null, part?: string | null, separator = ', '): string | null {
  const name = (series ?? '').trim();
  if (!name) return null;
  const label = seriesPartLabel(part);
  return label ? `${name}${separator}${label}` : name;
}

interface SeriesPartSortKey {
  /** 0 = numbered, 1 = non-numeric label, 2 = unnumbered ("Extra") */
  tier: number;
  value: number;
  isRange: number;
}

function seriesPartSortKey(part?: string | null): SeriesPartSortKey {
  const text = (part ?? '').trim();
  if (!text) return { tier: 2, value: Infinity, isRange: 0 };

  const numMatch = text.match(/\d+(?:[.,]\d+)?/);
  if (!numMatch) return { tier: 1, value: Infinity, isRange: 0 };

  const value = Number.parseFloat(numMatch[0].replace(',', '.'));
  const isRange = /\d\s*[-–—]\s*\d/.test(text) ? 1 : 0;
  return { tier: 0, value, isRange };
}

/**
 * Sort series books in ascending numerical order by `seriesPart`, placing
 * single positions before ranges at the same number, non-numeric labels next,
 * and unnumbered ("Extra") entries at the bottom. Stable for ties.
 */
export function sortSeriesBooks<T extends { seriesPart?: string | null }>(books: readonly T[]): T[] {
  return [...books].sort((a, b) => {
    const ka = seriesPartSortKey(a.seriesPart);
    const kb = seriesPartSortKey(b.seriesPart);
    if (ka.tier !== kb.tier) return ka.tier - kb.tier;
    if (ka.value !== kb.value) return ka.value - kb.value;
    return ka.isRange - kb.isRange;
  });
}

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

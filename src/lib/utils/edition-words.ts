/**
 * Component: Automatic-Search Match Gates (G1: release subtitles that only describe the edition)
 * Documentation: documentation/phase3/match-gates.md
 */

import { KEPT_APOSTROPHE } from './match-normalize';

/** Words that make a subtitle an edition description on their own */
const EDITION_NOUNS = new Set(['edition', 'unabridged']);
/** Words that may stand beside them. "Abridged" is left out: it is a different recording */
const EDITION_QUALIFIERS = new Set([
  'special', 'deluxe', 'anniversary', 'collector', 'collectors', 'definitive',
  'expanded', 'extended', 'limited', 'revised', 'updated',
]);
/** "40th", "1st": which anniversary or edition, never a series position */
const ORDINAL_RE = /^\d+(?:st|nd|rd|th)$/;

/**
 * True when every word of a release subtitle describes the edition, so it names no other book.
 *   "special edition", "40th anniversary edition", "unabridged" → true
 *   "messiah special edition", "book 2 special edition", "abridged edition", "special" → false
 */
export function isEditionDescription(words: string[]): boolean {
  const plain = words.map((word) => word.replaceAll(KEPT_APOSTROPHE, '')); // "Collector's" keeps a marked apostrophe
  return plain.some((word) => EDITION_NOUNS.has(word)) &&
    plain.every((word) => EDITION_NOUNS.has(word) || EDITION_QUALIFIERS.has(word) || ORDINAL_RE.test(word));
}

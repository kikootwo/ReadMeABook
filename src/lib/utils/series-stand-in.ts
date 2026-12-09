/**
 * Component: Automatic-Search Match Gates (G3 series stand-in: the catalog series name and number for the author)
 * Documentation: documentation/phase3/match-gates.md
 */

import { CatalogSeries, catalogPosition, isPositionWord, releasePositionTokens, singlePositionAt } from './match-gates';
import { FULLWIDTH_RE, fromFullwidth, isWordInTitle, normalizeForMatching } from './match-normalize';

/** Words that number an episode instead of naming it ("Folge 60"); never evidence of the title */
const EPISODE_WORDS = new Set(['part', 'teil', 'folge', 'episode', 'band']);

/** A significant word: three letters or more, not a stop word */
const isSignificant = (word: string, stop: Set<string>): boolean =>
  !stop.has(word) && (word.match(/\p{L}/gu)?.length ?? 0) >= 3;

/**
 * The first number left in the release once every run of the series name's words is taken out, so a digit of
 * the name ("Phase 2") is never it. Read as G4c reads numbers; a range or a number before a unit is skipped,
 * a longer number (a year) is returned as written. Null when nothing is left or the name is not in the release.
 *   "Die.drei.Ausrufezeichen.060.-.Liebes-Chaos" (Die drei !!!) → "60"
 *   "Die drei !!! 061 - Liebes-Chaos MP3 60" → "61"; "Phase 2 - Rogue Moon - Book 5" (Phase 2) → "5"
 */
export function firstNumberOutsideSeries(release: string, series: string, characterReplacements?: Record<string, string>): string | null {
  const tokens = releasePositionTokens(release, characterReplacements);
  const name = releasePositionTokens(series, characterReplacements);
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (name.length > 0 && name.every((word, n) => tokens[i + n] === word)) i += name.length - 1;
    else rest.push(tokens[i]);
  }
  if (rest.length === tokens.length) return null;
  for (let i = 0; i < rest.length; i++) {
    if (/^\d{4,}$/.test(rest[i])) return rest[i];
    const position = singlePositionAt(rest, i);
    if (position !== null) return position;
  }
  return null;
}

/**
 * G3 exception (automatic search only): a release with no author may still be the book when all of these hold
 * 1. the catalog series part is one number (catalogPosition: "60", "060", "Book 60", "2.5")
 * 2. the normalized series name has a significant word and appears as whole words in the release
 * 3. the first number left in the release once the series name is taken out is that number
 *    (firstNumberOutsideSeries); a later number never counts, so "… 061 - Liebes-Chaos MP3 60" fails
 * 4. a significant title word outside the series name, numbers and position words is in the release:
 *    a title that is only the series and a number ("Die drei !!! 60", "Folge 60") gives no evidence of its own
 * The title gates (coverage, G4a, G4b, G4c) still run; the exception adds no author score.
 *   "Liebes-Chaos" (Die drei !!!, part 60) vs "Die.drei.Ausrufezeichen.060.-.Liebes-Chaos" → true
 *   "Die drei !!! 60" (Die drei !!!, part 60) vs "Die.drei.Fragezeichen.060" → false
 */
export function seriesStandsIn(
  title: string, release: string, stopWords: string[], characterReplacements?: Record<string, string>, catalog: CatalogSeries = {},
): boolean {
  const position = catalogPosition(catalog.seriesPart);
  if (position === null || !catalog.series) return false;
  const stop = new Set(stopWords);
  const series = normalizeForMatching(catalog.series.replace(FULLWIDTH_RE, fromFullwidth), characterReplacements);
  const seriesWords = series.split(' ').filter(Boolean);
  if (!seriesWords.some((word) => isSignificant(word, stop))) return false;

  const releaseText = normalizeForMatching(release, characterReplacements);
  if (!` ${releaseText} `.includes(` ${series} `)) return false;
  const seriesName = catalog.series.replace(FULLWIDTH_RE, fromFullwidth);
  if (firstNumberOutsideSeries(release, seriesName, characterReplacements) !== position) return false;

  const seriesSet = new Set(seriesWords);
  const releaseWords = releaseText.split(' ');
  return normalizeForMatching(title, characterReplacements).split(' ').some((word) =>
    isSignificant(word, stop) && !seriesSet.has(word) && !isPositionWord(word) && !EPISODE_WORDS.has(word) &&
    isWordInTitle(word, releaseWords, releaseText));
}

/**
 * Component: Audiobook release language hints and automatic eligibility
 * Documentation: documentation/phase3/release-language.md
 */

import { splitSubtitle } from './match-normalize';
import { requestLanguageOptions, releaseLanguages, type ReleaseLanguage, type ReleaseLanguageOptions } from './release-language-settings';

type Book = { title: string; author: string; searchTitle?: string };
export interface LanguageHint {
  language: ReleaseLanguage | null;
  confidence: 'high' | 'contextual' | 'unknown';
  indicators: string[];
  excluded: boolean;
  reason: string;
}

// Fold spelling and token boundaries without joining arbitrary words across punctuation.
function words(text: string) {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Only these known German markers tolerate internal breaks or an umlaut replaced by a space.
// After words(), every separator is exactly one space.
const markers: [ReleaseLanguage, RegExp][] = [
  ['de', /(?:^| )(u ?n ?g ?e ?k(?: ?u(?: ?e)?| ) ?r ?z ?t|h(?: ?o(?: ?e)?| ) ?r ?b ?u ?c ?h|deutsch)(?!\S)/],
  ['fr', /(?:^| )(francais|livre audio)(?!\S)/],
  ['es', /(?:^| )(espanol|castellano)(?!\S)/],
  ['it', /(?:^| )(italiano)(?!\S)/],
  ['nl', /(?:^| )(nederlands|luisterboek)(?!\S)/],
  ['da', /(?:^| )(dansk)(?!\S)/],
  ['sv', /(?:^| )(svenska|ljudbok)(?!\S)/],
  ['no', /(?:^| )(norsk|lydbok)(?!\S)/],
];

// English names of languages are common in prose. Require a tag, suffix or format context.
const names = Object.entries(releaseLanguages) as [ReleaseLanguage, string][];
const media = /^(?:mp3|m4[ab]|flac|audio(?:book)?|web|edition|unabridged|audiolibro|\d+kbps|nzb)$/;

function detect(text: string, original: string): Pick<LanguageHint, 'language' | 'confidence' | 'indicators'> {
  const found = new Set<ReleaseLanguage>();
  const indicators: string[] = [];
  for (const [language, pattern] of markers) {
    const match = pattern.exec(text);
    if (match) {
      found.add(language);
      indicators.push(match[1]);
    }
  }
  const tokens = text.split(' ');
  for (const [language, label] of names) {
    const name = label.toLowerCase();
    const pos = tokens.lastIndexOf(name);
    if (pos < 0) continue;
    if (pos === tokens.length - 1 || media.test(tokens[pos + 1]) ||
        original.includes('[' + name + ']') || original.includes('(' + name + ')')) {
      found.add(language);
      indicators.push(label);
    }
  }
  if (found.size === 1) return { language: [...found][0], confidence: 'high', indicators };
  // Unabridged describes the edition. Infer English only in the absence of stronger markers.
  if (!found.size && tokens.includes('unabridged')) {
    return { language: 'en', confidence: 'high', indicators: ['unabridged'] };
  }
  if (!found.size && /(?:^| )web dk(?!\S)/.test(text)) {
    return { language: 'da', confidence: 'contextual', indicators: ['WEB-DK'] };
  }
  return { language: null, confidence: 'unknown', indicators };
}

/** Build once per search. Keep the publisher's title intact for display and ranking. */
export function releaseLanguageCheck(options: ReleaseLanguageOptions, regionLanguage: ReleaseLanguage, book: Book) {
  const preferred = options.preferred === 'region' ? regionLanguage : options.preferred;
  // An indexer may omit a subtitle or reverse "First Last" in the author field.
  const titles = [...new Set([book.title, book.searchTitle || ''])].filter(Boolean)
    .map(title => ({ full: words(title), main: words(splitSubtitle(title)?.main || '') }))
    .sort((a, b) => b.full.length - a.full.length);
  const author = words(book.author);
  const authorParts = author.split(' ').filter(part => part.length >= 4);
  const terms = options.excludedTerms.split('\n').map(words).filter(Boolean);

  return (title: string): LanguageHint => {
    let text = ' ' + words(title) + ' ';
    // Replace a single occurrence per field. A separate, repeated language tag still counts.
    for (const { full, main } of titles) {
      const field = text.includes(' ' + full + ' ') ? full : main;
      if (field) text = text.replace(' ' + field + ' ', ' # ');
    }
    if (author) {
      if (text.includes(' ' + author + ' ')) {
        text = text.replace(' ' + author + ' ', ' # ');
      } else {
        // Initials such as K must not consume the middle of a damaged "Unge k rzt".
        for (const part of authorParts) text = text.replace(' ' + part + ' ', ' # ');
      }
    }
    const hint = detect(text.trim(), title.toLowerCase());
    const { language, confidence, indicators } = hint;
    const evidence = indicators.join(', ');
    const actionable = confidence === 'high' || options.mode === 'strict';
    const custom = terms.some(term => text.includes(' ' + term + ' '));
    const mismatch = language && actionable ? language !== preferred : !options.allowUnknown;
    const reason = custom ? 'Matches an excluded term'
      : !language ? (evidence ? 'Conflicting language markers: ' + evidence : 'No clear language marker')
      : releaseLanguages[language] + (confidence === 'contextual' ? ' (possible)' : '') + ': ' + evidence;
    return {
      ...hint,
      excluded: options.enabled && (custom || mismatch),
      reason: reason + '. Preferred language: ' + releaseLanguages[preferred] + '.',
    };
  };
}

// The check already excludes actionable mismatches. Conservative treats weak clues like unknowns.
function languagePriority(hint: LanguageHint, options: ReleaseLanguageOptions) {
  if (hint.excluded) return 2;
  return hint.language && (hint.confidence === 'high' || options.mode === 'strict') ? 0 : 1;
}

/** Keep score order within preferred matches, allowed unknowns and manual-only picks. */
export function interactiveLanguageResults<T extends { title: string }>(
  ranked: T[], options: ReleaseLanguageOptions, region: ReleaseLanguage, book: Book, limit: number,
) {
  if (!options.enabled) return ranked.slice(0, limit).map((result, i) => ({ ...result, rank: i + 1 }));
  const check = releaseLanguageCheck(options, region, book);
  const groups: { result: T; hint: LanguageHint }[][] = [[], [], []];
  for (const result of ranked) {
    const hint = check(result.title);
    groups[languagePriority(hint, options)].push({ result, hint });
  }
  return groups.flat().slice(0, limit).map(({ result, hint }, i) => ({
    ...result, rank: i + 1, ...(options.showIndicators && { languageHint: hint }),
  }));
}

/** Prefer detected matches for both system defaults and explicit requests. */
export function automaticLanguageFilter<T extends { title: string; indexer: string }>(
  results: T[], rawSettings: string | null, override: string | null | undefined,
  region: ReleaseLanguage, book: Book, logger: { info: (message: string) => void },
) {
  const options = requestLanguageOptions(rawSettings, override);
  const matches = new Set<string>();
  if (!options.enabled) return { searchResults: results, matches };

  const check = releaseLanguageCheck(options, region, book);
  const searchResults = results.filter(result => {
    const hint = check(result.title);
    if (hint.excluded) {
      logger.info(`Skipping "${result.title}" (${result.indexer}): ${hint.reason}`);
      return false;
    }
    if (languagePriority(hint, options) === 0) matches.add(result.title);
    return true;
  });
  return { searchResults, matches };
}

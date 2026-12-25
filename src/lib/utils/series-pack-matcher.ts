/**
 * Component: Series Pack Book Matcher
 * Documentation: documentation/features/series-pack-download.md
 *
 * Matches discovered book groups from a downloaded series pack against the known
 * catalog books of that series. Constraining matching to the series's book list
 * is instant (no Audible rate-limit scraping) and handles title variants
 * (e.g. UK/US "Philosopher's Stone" vs "Sorcerer's Stone") via series position.
 */

import path from 'path';
import { compareTwoStrings } from 'string-similarity';
import type { DiscoveredAudiobook } from './bulk-import-scanner';
import { normalizeForMatching, splitSubtitle } from './match-normalize';

export interface SeriesTargetBook {
  requestId?: string;
  audiobookId?: string;
  downloadHistoryId?: string;
  asin: string;
  title: string;
  author?: string;
  seriesPart?: string | null;
  durationMinutes?: number | null;
  /** True if the user wants this book imported from the pack; false if already owned/unselected. */
  requested: boolean;
}

export interface MatchedSeriesBook {
  group: DiscoveredAudiobook;
  book: SeriesTargetBook;
  confidence: number;
  reason: string;
}

export interface SeriesPackMatchResult {
  matched: MatchedSeriesBook[];
  skippedNotRequested: MatchedSeriesBook[];
  unmatchedGroups: DiscoveredAudiobook[];
  missingRequestedBooks: SeriesTargetBook[];
}

export interface MatchSeriesPackOptions {
  seriesTitle?: string;
  minConfidence?: number;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'on', 'in', 'at', 'by', 'for', 'and', 'to', 'book', 'volume', 'vol', 'part',
]);

/**
 * Parse a numeric series position from a catalog `seriesPart` or folder/file label.
 * Handles "1", "03", "2.5", "Book 3", "Part 2", "#4", "Vol. 5", "01 - Title".
 */
export function parseSeriesPosition(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Bare number: "1", "03", "2.5"
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number.parseFloat(trimmed);
    return Number.isFinite(n) && n < 1000 ? n : null;
  }

  // Explicit marker: "Book 3", "Vol. 2.5", "Part 4", "#1", "Bk 02", "Tome 3"
  const marker = trimmed.match(/\b(?:book|bk|vol|volume|part|tome)\s*\.?\s*#?\s*(\d{1,3}(?:\.\d+)?)\b/i)
    ?? trimmed.match(/(?:^|[\s([{-])#(\d{1,3}(?:\.\d+)?)\b/);
  if (marker) {
    const n = Number.parseFloat(marker[1]);
    return Number.isFinite(n) ? n : null;
  }

  // Leading number prefix: "01 - Sorcerer's Stone", "02. Chamber of Secrets", "3_Prisoner"
  const leading = trimmed.match(/^0?(\d{1,2}(?:\.\d+)?)\s*(?:[-–—._)\]]|\s+-)/);
  if (leading) {
    const n = Number.parseFloat(leading[1]);
    return Number.isFinite(n) ? n : null;
  }

  return null;
}

/**
 * Clean a title/label by removing the series name prefix, leading numbers, and subtitle
 * so we compare the book's own distinctive title words.
 */
function stripToBookCore(raw: string, normSeries: string): string {
  const split = splitSubtitle(raw);
  const candidate = split ? split.main : raw;
  let norm = normalizeForMatching(candidate);
  if (normSeries && norm.startsWith(normSeries)) {
    const remainder = norm.slice(normSeries.length).trim();
    if (remainder.length >= 3) {
      norm = remainder;
    }
  }
  // Strip leading volume tokens like "book 1" or "01"
  norm = norm.replace(/^(?:(?:book|bk|vol|volume|part|tome)\s+)?\d+(?:\.\d+)?\s+/, '').trim();
  return norm;
}

function titleSimilarity(groupText: string, bookTitle: string, normSeries: string): number {
  const normGroup = normalizeForMatching(groupText);
  const normBook = normalizeForMatching(bookTitle);
  if (!normGroup || !normBook) return 0;

  const coreGroup = stripToBookCore(groupText, normSeries);
  const coreBook = stripToBookCore(bookTitle, normSeries);

  if (coreBook && coreGroup && (coreGroup === coreBook || normGroup.includes(coreBook))) {
    return 1.0;
  }
  if (normGroup.includes(normBook)) {
    return 1.0;
  }

  const bookWords = (coreBook || normBook)
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  const groupWords = new Set(normGroup.split(/\s+/).filter(Boolean));

  let wordCoverage = 0;
  if (bookWords.length > 0) {
    const hits = bookWords.filter((w) => groupWords.has(w)).length;
    wordCoverage = hits / bookWords.length;
  }

  const fuzzyFull = compareTwoStrings(normGroup, normBook);
  const fuzzyCore = coreGroup && coreBook ? compareTwoStrings(coreGroup, coreBook) : 0;

  return Math.max(wordCoverage, fuzzyFull, fuzzyCore);
}

function extractGroupLabels(group: DiscoveredAudiobook): string[] {
  const labels: string[] = [];
  if (group.metadata.title) labels.push(group.metadata.title);
  if (group.folderName) labels.push(group.folderName);
  if (group.audioFiles[0]) {
    const stem = path.basename(group.audioFiles[0], path.extname(group.audioFiles[0]));
    if (stem) labels.push(stem);
  }
  return labels;
}

function extractGroupPosition(group: DiscoveredAudiobook): number | null {
  for (const label of extractGroupLabels(group)) {
    const pos = parseSeriesPosition(label);
    if (pos !== null) return pos;
  }
  return null;
}

interface CandidateScore {
  groupIndex: number;
  bookIndex: number;
  confidence: number;
  reason: string;
}

/**
 * Match discovered pack groups 1:1 against the series's known catalog books.
 */
export function matchGroupsToSeriesBooks(
  groups: DiscoveredAudiobook[],
  targetBooks: SeriesTargetBook[],
  options: MatchSeriesPackOptions = {}
): SeriesPackMatchResult {
  const minConfidence = options.minConfidence ?? 0.65;
  const normSeries = options.seriesTitle ? normalizeForMatching(options.seriesTitle) : '';

  // Count how many target books share each numeric position (unique positions are high-signal)
  const positionCounts = new Map<number, number>();
  const bookPositions = targetBooks.map((b) => {
    const pos = parseSeriesPosition(b.seriesPart);
    if (pos !== null) {
      positionCounts.set(pos, (positionCounts.get(pos) ?? 0) + 1);
    }
    return pos;
  });

  const candidates: CandidateScore[] = [];

  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const labels = extractGroupLabels(group);
    const groupPos = extractGroupPosition(group);

    for (let bi = 0; bi < targetBooks.length; bi++) {
      const book = targetBooks[bi];
      const bookPos = bookPositions[bi];

      // 1. Direct ASIN match
      if (group.extractedAsin && book.asin && group.extractedAsin.toUpperCase() === book.asin.toUpperCase()) {
        candidates.push({
          groupIndex: gi,
          bookIndex: bi,
          confidence: 1.0,
          reason: 'exact_asin',
        });
        continue;
      }

      // 2. Best title similarity across metadata title, folder name, and first filename
      let bestSim = 0;
      for (const label of labels) {
        const sim = titleSimilarity(label, book.title, normSeries);
        if (sim > bestSim) bestSim = sim;
      }

      // 3. Position corroboration / conflict
      let confidence = bestSim;
      let reason = 'title_match';

      if (groupPos !== null && bookPos !== null) {
        if (groupPos === bookPos) {
          const isUniquePos = positionCounts.get(bookPos) === 1;
          if (bestSim >= 0.45) {
            confidence = Math.min(0.99, Math.max(bestSim + 0.25, 0.9));
            reason = 'position_and_title';
          } else if (isUniquePos) {
            // Handles UK/US title variants ("Philosopher's Stone" vs "Sorcerer's Stone")
            confidence = Math.max(bestSim, 0.72);
            reason = 'unique_position';
          }
        } else {
          // Explicit position conflict (e.g. group says Book 2, target is Book 5)
          confidence = Math.max(0, bestSim - 0.55);
          reason = 'position_conflict';
        }
      }

      if (confidence >= minConfidence) {
        candidates.push({
          groupIndex: gi,
          bookIndex: bi,
          confidence: Math.round(confidence * 100) / 100,
          reason,
        });
      }
    }
  }

  // Greedy 1:1 bipartite assignment by highest confidence first
  candidates.sort((a, b) => b.confidence - a.confidence);

  const assignedGroups = new Set<number>();
  const assignedBooks = new Set<number>();
  const matched: MatchedSeriesBook[] = [];
  const skippedNotRequested: MatchedSeriesBook[] = [];

  for (const c of candidates) {
    if (assignedGroups.has(c.groupIndex) || assignedBooks.has(c.bookIndex)) {
      continue;
    }
    assignedGroups.add(c.groupIndex);
    assignedBooks.add(c.bookIndex);

    const entry: MatchedSeriesBook = {
      group: groups[c.groupIndex],
      book: targetBooks[c.bookIndex],
      confidence: c.confidence,
      reason: c.reason,
    };

    if (entry.book.requested) {
      matched.push(entry);
    } else {
      skippedNotRequested.push(entry);
    }
  }

  const unmatchedGroups = groups.filter((_, idx) => !assignedGroups.has(idx));
  const missingRequestedBooks = targetBooks.filter(
    (book, idx) => book.requested && !assignedBooks.has(idx)
  );

  return {
    matched,
    skippedNotRequested,
    unmatchedGroups,
    missingRequestedBooks,
  };
}

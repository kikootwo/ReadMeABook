/**
 * Component: Series Pack Ranking Algorithm
 * Documentation: documentation/features/series-pack-download.md
 *
 * Interactive-mode ranker for multi-book series pack releases.
 * Unlike the single-book automatic ranker (which rejects packs via title coverage
 * and G4c volume conflict gates), this ranker scores series/author match, pack
 * indicators & range coverage against requested series parts, aggregate size sanity,
 * format, seeders, and configured indexer bonuses.
 */

import { compareTwoStrings } from 'string-similarity';
import {
  BonusModifier,
  IndexerFlagConfig,
  TorrentResult,
} from './ranking-algorithm';
import { drmReleaseMarker } from './drm-release';
import { normalizeForMatching } from './match-normalize';
import { isAuthorPresent } from './match-gates';

export interface SeriesPackSearchRequest {
  seriesTitle: string;
  author: string;
  bookCount?: number;
  totalDurationMinutes?: number;
  requestedParts?: number[];
}

export interface RankSeriesPacksOptions {
  indexerPriorities?: Map<number, number>;
  flagConfigs?: IndexerFlagConfig[];
  stopWords?: string[];
}

export interface DetectedPackRange {
  start: number;
  end: number;
}

export interface SeriesPackScoreBreakdown {
  matchScore: number;   // 0-50
  packScore: number;    // 0-25
  sizeScore: number;    // 0-10
  formatScore: number;  // 0-7
  seederScore: number;  // 0-8
  totalScore: number;   // 0-100
  notes: string[];
}

export interface RankedSeriesPack extends TorrentResult {
  score: number;
  bonusModifiers: BonusModifier[];
  bonusPoints: number;
  finalScore: number;
  rank: number;
  breakdown: SeriesPackScoreBreakdown;
  detectedRange?: DetectedPackRange;
  isLikelyPack: boolean;
  estimatedCoverageNote: string;
}

const DEFAULT_STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'on', 'in', 'at', 'by', 'for', 'and', 'to', 'series', 'saga', 'trilogy',
]);

const PACK_KEYWORD_RE = /\b(complete|collection|series|trilogy|duology|tetralogy|pentology|box\s*set|boxset|omnibus|anthology|bundle|pack|all\s+books|full\s+series|books\s+\d|vols?\.?\s+\d)/i;

const SINGLE_VOLUME_RE = /\b(?:book|bk|vol|volume|part|tome)\s*\.?\s*#?\s*\d{1,2}\b(?!\s*(?:-|–|—|to|through)\s*\d)/i;
const HASH_VOLUME_RE = /(?:^|[\s([{-])#\d{1,2}\b(?!\s*(?:-|–|—|to)\s*#?\d)/i;

/**
 * Parse a book range from a release title (e.g. "Books 1-7", "Vols 1-3", "01-07", "1 to 7").
 * Ignores 4-digit years (e.g. "2015-2023"), dates ("2020-05-01"), and bitrates ("64-128 kbps").
 */
export function parsePackRange(title: string): DetectedPackRange | null {
  // Strip dates like 2020-05-01 and bitrates like 64-128 kbps before matching
  const cleaned = title
    .replace(/\b\d{4}[-./]\d{1,2}[-./]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,3}\s*[-–—]\s*\d{1,3}\s*(?:kbps|kb\/s|mb|gb|hrs?|hours?|mins?|cd|discs?)\b/gi, ' ');

  // Prefer explicit range after volume word: "Books 1-7", "Vols. 1 - 3", "T1-T7"
  const explicitMatch = cleaned.match(
    /\b(?:books?|bks?|vols?\.?|volumes?|parts?|tomes?|t)\s*#?\s*(\d{1,2})\s*(?:-|–|—|\bto\b|\bthrough\b)\s*(?:t|#)?\s*(\d{1,2})\b/i
  );
  if (explicitMatch) {
    const start = Number.parseInt(explicitMatch[1], 10);
    const end = Number.parseInt(explicitMatch[2], 10);
    if (start >= 0 && end > start && end <= 99) {
      return { start, end };
    }
  }

  // Bare range bounded by separators/brackets: "(1-7)", "[01-07]", "Series 1-7"
  const bareMatch = cleaned.match(
    /(?:^|[\s([{-])0?(\d{1,2})\s*(?:-|–|—|\bto\b)\s*0?(\d{1,2})(?=$|[\s)\]},.-])/i
  );
  if (bareMatch) {
    const start = Number.parseInt(bareMatch[1], 10);
    const end = Number.parseInt(bareMatch[2], 10);
    if (start >= 0 && end > start && end <= 99) {
      return { start, end };
    }
  }

  return null;
}

export function hasPackKeyword(title: string): boolean {
  return PACK_KEYWORD_RE.test(title);
}

export function detectSingleVolumeOnly(title: string): boolean {
  if (parsePackRange(title) !== null || hasPackKeyword(title)) {
    return false;
  }
  return SINGLE_VOLUME_RE.test(title) || HASH_VOLUME_RE.test(title);
}

function significantWords(text: string, stopWords: Set<string>): string[] {
  return normalizeForMatching(text)
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !stopWords.has(w));
}

function scoreSeriesAndAuthor(
  title: string,
  request: SeriesPackSearchRequest,
  stopWords: Set<string>,
  notes: string[]
): number {
  const normRelease = normalizeForMatching(title);
  const normSeries = normalizeForMatching(request.seriesTitle);
  if (!normRelease || !normSeries) return 0;

  const seriesWords = significantWords(request.seriesTitle, stopWords);
  const releaseWords = new Set(normRelease.split(/\s+/).filter(Boolean));

  let seriesScore = 0;
  if (seriesWords.length > 0) {
    const matched = seriesWords.filter((w) => releaseWords.has(w)).length;
    const coverage = matched / seriesWords.length;
    if (normRelease.includes(normSeries)) {
      seriesScore = 35;
      notes.push('Exact series name match');
    } else if (coverage >= 0.8) {
      seriesScore = Math.round(30 * coverage);
    } else {
      const sim = compareTwoStrings(normSeries, normRelease);
      seriesScore = Math.round(Math.max(coverage * 22, sim * 25));
    }
  }

  let authorScore = 0;
  if (request.author.trim()) {
    const authors = request.author
      .split(/[,;&]|\band\b/i)
      .map((a) => normalizeForMatching(a))
      .filter(Boolean);
    if (authors.length > 0 && isAuthorPresent(normRelease, authors)) {
      authorScore = 15;
    } else {
      const normAuthor = normalizeForMatching(request.author);
      const authorWords = normAuthor.split(/\s+/).filter((w) => w.length >= 3);
      const surname = authorWords[authorWords.length - 1];
      if (surname && releaseWords.has(surname)) {
        authorScore = 10;
      }
    }
  }

  return Math.min(50, seriesScore + authorScore);
}

function scorePackSignals(
  title: string,
  request: SeriesPackSearchRequest,
  notes: string[]
): { score: number; detectedRange?: DetectedPackRange; isLikelyPack: boolean; coverageNote: string } {
  const range = parsePackRange(title);
  const hasKeyword = hasPackKeyword(title);
  const singleOnly = detectSingleVolumeOnly(title);

  if (singleOnly) {
    notes.push('Looks like a single book, not a pack');
    return {
      score: 0,
      isLikelyPack: false,
      coverageNote: 'Single book release',
    };
  }

  let score = 0;
  let coverageNote = '';

  if (range) {
    const span = range.end - range.start + 1;
    score += 12;
    if (request.requestedParts && request.requestedParts.length > 0) {
      const covered = request.requestedParts.filter(
        (p) => p >= range.start && p <= range.end
      ).length;
      const ratio = covered / request.requestedParts.length;
      score += Math.round(ratio * 13);
      coverageNote = `Range ${range.start}–${range.end} (${covered}/${request.requestedParts.length} selected)`;
      notes.push(coverageNote);
    } else {
      score += Math.min(10, span * 2);
      coverageNote = `Books ${range.start}–${range.end}`;
      notes.push(coverageNote);
    }
  }

  if (hasKeyword) {
    score = Math.min(25, score + (range ? 4 : 16));
    if (!coverageNote) {
      coverageNote = 'Series pack / collection';
      notes.push(coverageNote);
    }
  }

  const isLikelyPack = range !== null || hasKeyword;
  if (!isLikelyPack) {
    coverageNote = 'No explicit pack range detected';
  }

  return {
    score: Math.min(25, score),
    detectedRange: range ?? undefined,
    isLikelyPack,
    coverageNote,
  };
}

function scorePackSize(
  sizeBytes: number,
  request: SeriesPackSearchRequest,
  notes: string[]
): number {
  const sizeMB = sizeBytes / (1024 * 1024);
  if (request.totalDurationMinutes && request.totalDurationMinutes > 0) {
    const mbPerMin = sizeMB / request.totalDurationMinutes;
    if (mbPerMin >= 0.8) {
      notes.push(`Good pack size (${(sizeMB / 1024).toFixed(1)} GB)`);
      return 10;
    }
    if (mbPerMin >= 0.35) {
      return 7;
    }
    if (mbPerMin >= 0.15) {
      notes.push('Compact pack size — verify all books are included');
      return 4;
    }
    notes.push('Small for full series runtime — may be incomplete or single book');
    return 1;
  }

  const expectedBooks = request.requestedParts?.length || request.bookCount || 2;
  const mbPerBook = sizeMB / Math.max(1, expectedBooks);
  if (mbPerBook >= 150) return 10;
  if (mbPerBook >= 60) return 7;
  if (mbPerBook >= 25) return 4;
  notes.push('Small size for multiple books — check contents');
  return 1;
}

function scoreFormat(result: TorrentResult): number {
  if (result.format === 'M4B') return result.hasChapters ? 7 : 6;
  if (result.format === 'FLAC') return 5;
  if (result.format === 'M4A') return 4;
  if (result.format === 'MP3') return 3;
  return 1;
}

function scoreSeeders(result: TorrentResult): number {
  if (result.protocol === 'usenet' || result.seeders === undefined) {
    return 8;
  }
  return Math.min(8, Math.round(Math.log10(result.seeders + 1) * 3.2));
}

function calculateBonuses(
  baseScore: number,
  result: TorrentResult,
  options: RankSeriesPacksOptions
): { bonusModifiers: BonusModifier[]; bonusPoints: number } {
  const bonusModifiers: BonusModifier[] = [];

  if (options.indexerPriorities && result.indexerId !== undefined) {
    const priority = options.indexerPriorities.get(result.indexerId);
    if (priority !== undefined && priority > 0) {
      const multiplier = priority / 25;
      const points = Math.round(baseScore * multiplier * 10) / 10;
      bonusModifiers.push({
        type: 'indexer_priority',
        value: multiplier,
        points,
        reason: `Indexer priority (${priority}/25)`,
      });
    }
  }

  if (options.flagConfigs && result.flags && result.flags.length > 0) {
    const configMap = new Map<string, number>();
    for (const cfg of options.flagConfigs) {
      configMap.set(cfg.name.trim().toLowerCase(), cfg.modifier);
    }
    for (const flag of result.flags) {
      const modifier = configMap.get(flag.trim().toLowerCase());
      if (modifier !== undefined && modifier !== 0) {
        const multiplier = modifier / 100;
        const points = Math.round(baseScore * multiplier * 10) / 10;
        bonusModifiers.push({
          type: 'indexer_flag',
          value: multiplier,
          points,
          reason: `Flag: ${flag} (${modifier > 0 ? '+' : ''}${modifier}%)`,
        });
      }
    }
  }

  const bonusPoints = Math.round(bonusModifiers.reduce((sum, m) => sum + m.points, 0) * 10) / 10;
  return { bonusModifiers, bonusPoints };
}

/**
 * Rank indexer results as series packs for interactive selection.
 * Drops only tiny releases (< 20 MB); never hides borderline matches so the user can decide.
 */
export function rankSeriesPacks(
  results: TorrentResult[],
  request: SeriesPackSearchRequest,
  options: RankSeriesPacksOptions = {}
): RankedSeriesPack[] {
  const stopWords = options.stopWords
    ? new Set(options.stopWords.map((w) => w.toLowerCase()))
    : DEFAULT_STOP_WORDS;

  const MIN_SIZE_BYTES = 20 * 1024 * 1024;
  const scored: RankedSeriesPack[] = [];

  for (const result of results) {
    if (result.size > 0 && result.size < MIN_SIZE_BYTES) {
      continue;
    }

    const notes: string[] = [];
    const drm = drmReleaseMarker(result.title);
    const matchScore = scoreSeriesAndAuthor(result.title, request, stopWords, notes);
    const pack = scorePackSignals(result.title, request, notes);
    const sizeScore = scorePackSize(result.size, request, notes);
    const formatScore = scoreFormat(result);
    const seederScore = scoreSeeders(result);

    let totalScore = matchScore + pack.score + sizeScore + formatScore + seederScore;
    if (drm) {
      notes.push(`Audible DRM (${drm}) — cannot be played without decryption`);
      totalScore = Math.max(0, totalScore - 50);
    }
    totalScore = Math.min(100, Math.max(0, totalScore));

    const { bonusModifiers, bonusPoints } = calculateBonuses(totalScore, result, options);
    const finalScore = Math.round((totalScore + bonusPoints) * 10) / 10;

    scored.push({
      ...result,
      score: totalScore,
      bonusModifiers,
      bonusPoints,
      finalScore,
      rank: 0,
      breakdown: {
        matchScore,
        packScore: pack.score,
        sizeScore,
        formatScore,
        seederScore,
        totalScore,
        notes,
      },
      detectedRange: pack.detectedRange,
      isLikelyPack: pack.isLikelyPack,
      estimatedCoverageNote: pack.coverageNote,
    });
  }

  scored.sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    const dateA = a.publishDate ? new Date(a.publishDate).getTime() : 0;
    const dateB = b.publishDate ? new Date(b.publishDate).getTime() : 0;
    return dateB - dateA;
  });

  scored.forEach((item, index) => {
    item.rank = index + 1;
  });

  return scored;
}

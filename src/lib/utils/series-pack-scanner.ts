/**
 * Component: Series Pack Scanner
 * Documentation: documentation/features/series-pack-download.md
 *
 * Wraps the Bulk Import scanner (`discoverAudiobooks`) with series-pack-specific
 * handling:
 * 1. Detects nested archive files (.zip, .rar, .7z) when no audio is extracted.
 * 2. Splits flat-folder packs containing multiple standalone book files (e.g.
 *    "01 - Sorcerer's Stone.m4b", "02 - Chamber of Secrets.m4b") while never
 *    splitting multi-file chapters ("Chapter 01.mp3", "Track 02.mp3").
 * 3. Flags a single-file omnibus when multiple books were expected.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs/promises';
import {
  discoverAudiobooks,
  DiscoveredAudiobook,
  extractAsinFromString,
  MAX_SCAN_DEPTH,
} from './bulk-import-scanner';

const execFilePromise = promisify(execFile);

const ARCHIVE_EXTENSIONS = new Set(['.zip', '.rar', '.7z']);

/** Filenames that look like chapters/tracks/parts of ONE book — never split these. */
const CHAPTER_LIKE_RE = /^(?:(?:chapter|chap|ch|track|trk|part|pt|disc|disk|cd|section|sec|file|audio)\s*[-_.\s#]*\d+|\d{1,4})(?:\s*[-_.]?\s*\d{1,4})?$/i;

/** Multi-part single book pattern: "The Final Empire Part 1.m4b", "The Final Empire Disc 2.m4b". */
const MULTI_PART_SINGLE_BOOK_RE = /^(.*?)\s*[-_.\s]*(?:part|pt|disc|disk|cd|track|chap(?:ter)?|ch)\s*#?\s*\d{1,3}$/i;

/** Minimum duration (seconds) for an untagged file to count as a standalone book in a flat folder. */
const STANDALONE_BOOK_MIN_SECONDS = 30 * 60;

export interface SeriesPackScanResult {
  groups: DiscoveredAudiobook[];
  nestedArchivesFound: boolean;
  archiveFiles: string[];
  singleOmnibusFile: boolean;
}

export interface ScanSeriesPackOptions {
  expectedBookCount?: number;
  protectedRoots?: readonly string[];
  readDuration?: (filePath: string) => Promise<number | null>;
  discoverFn?: typeof discoverAudiobooks;
}

/**
 * Read audio duration in seconds via ffprobe (argv-only, no shell).
 */
export async function readAudioDurationSeconds(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFilePromise(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_entries', 'format=duration', filePath],
      { timeout: 15000 }
    );
    const data = JSON.parse(stdout);
    const dur = Number.parseFloat(data?.format?.duration);
    return Number.isFinite(dur) && dur > 0 ? dur : null;
  } catch {
    return null;
  }
}

async function findArchiveFiles(rootPath: string): Promise<string[]> {
  const archives: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH) return;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (ARCHIVE_EXTENSIONS.has(ext)) {
            archives.push(path.relative(rootPath, full).replace(/\\/g, '/'));
          }
        }
      }
    } catch {
      /* unreadable directory */
    }
  }

  await walk(rootPath, 0);
  return archives.sort();
}

function cleanFileStem(fileName: string): string {
  const stem = path.basename(fileName, path.extname(fileName));
  return stem
    .replace(/\[(?:B[A-Z0-9]{9}|\d{4})\]/gi, ' ')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function looksLikeChapterFile(fileName: string): boolean {
  const stem = path.basename(fileName, path.extname(fileName)).trim();
  return CHAPTER_LIKE_RE.test(stem);
}

function looksLikeMultiPartSingleBook(files: string[]): boolean {
  const prefixes = new Set<string>();
  for (const file of files) {
    const cleaned = cleanFileStem(file);
    const match = cleaned.match(MULTI_PART_SINGLE_BOOK_RE);
    const prefix = match?.[1]?.trim().toLowerCase();
    if (!prefix) return false;
    prefixes.add(prefix);
  }
  return prefixes.size === 1;
}

/**
 * Decide whether a single ungrouped folder of multiple audio files is actually a
 * flat-folder series pack (each file is its own book) rather than chapters of 1 book.
 */
async function maybeSplitFlatFolderPack(
  group: DiscoveredAudiobook,
  readDuration: (filePath: string) => Promise<number | null>
): Promise<DiscoveredAudiobook[] | null> {
  if (group.audioFiles.length < 2) return null;

  // Never split if files live in nested disc subfolders (e.g. CD1/01.mp3)
  if (group.audioFiles.some((f) => f.includes('/'))) return null;

  // Never split if any majority of files look like chapters/tracks ("Chapter 01.mp3", "01.mp3")
  const chapterLikeCount = group.audioFiles.filter(looksLikeChapterFile).length;
  if (chapterLikeCount >= Math.ceil(group.audioFiles.length / 2)) {
    return null;
  }

  // Never split a single book split into named parts/discs ("Book Title Part 1.m4b", "Book Title Part 2.m4b")
  if (looksLikeMultiPartSingleBook(group.audioFiles)) {
    return null;
  }

  // Require distinct cleaned stems (guards against identically-named files)
  if (new Set(group.audioFiles.map(cleanFileStem)).size < 2) {
    return null;
  }

  // Check container format & duration: standalone M4B files or long distinct-named files
  const allM4b = group.audioFiles.every((f) => path.extname(f).toLowerCase() === '.m4b');
  let longFileCount = 0;

  for (const file of group.audioFiles) {
    const dur = await readDuration(path.join(group.folderPath, file));
    if (dur !== null && dur >= STANDALONE_BOOK_MIN_SECONDS) {
      longFileCount++;
    }
  }

  const shouldSplit = allM4b || longFileCount >= 2;
  if (!shouldSplit) {
    return null;
  }

  const splitGroups: DiscoveredAudiobook[] = [];
  for (const file of group.audioFiles) {
    const fullPath = path.join(group.folderPath, file);
    let sizeBytes = 0;
    try {
      const stat = await fs.stat(fullPath);
      sizeBytes = stat.size;
    } catch {
      /* fallback 0 */
    }
    const cleaned = cleanFileStem(file);
    splitGroups.push({
      folderPath: group.folderPath,
      folderName: cleaned || group.folderName,
      relativePath: group.relativePath,
      audioFileCount: 1,
      totalSizeBytes: sizeBytes,
      metadata: {
        ...group.metadata,
        title: cleaned || undefined,
      },
      searchTerm: cleaned || file,
      metadataSource: 'file_name',
      extractedAsin: extractAsinFromString(file) ?? group.extractedAsin,
      audioFiles: [file],
      groupingKey: `flat:${file.toLowerCase()}`,
    });
  }

  return splitGroups;
}

/**
 * Scan a downloaded series pack directory into per-book DiscoveredAudiobook groups.
 */
export async function scanSeriesPack(
  rootPath: string,
  options: ScanSeriesPackOptions = {}
): Promise<SeriesPackScanResult> {
  const discover = options.discoverFn ?? discoverAudiobooks;
  const readDuration = options.readDuration ?? readAudioDurationSeconds;
  const expectedBookCount = options.expectedBookCount ?? 1;

  const [discovered, archiveFiles] = await Promise.all([
    discover(rootPath, undefined, undefined, options.protectedRoots ?? []),
    findArchiveFiles(rootPath),
  ]);

  let groups = discovered;

  // Flat-folder pack fallback: when 1 folder has multiple standalone book files
  if (groups.length === 1 && groups[0].audioFiles.length >= 2) {
    const flatSplit = await maybeSplitFlatFolderPack(groups[0], readDuration);
    if (flatSplit && flatSplit.length >= 2) {
      groups = flatSplit;
    }
  }

  const nestedArchivesFound = archiveFiles.length > 0 && groups.length === 0;
  const singleOmnibusFile = groups.length === 1 && expectedBookCount > 1;

  return {
    groups,
    nestedArchivesFound,
    archiveFiles,
    singleOmnibusFile,
  };
}

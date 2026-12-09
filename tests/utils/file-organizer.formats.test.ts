/**
 * Component: File Organization, Opus and raw AAC sources (real filesystem)
 * Documentation: documentation/phase3/file-organization.md
 *
 * The real organizer, the real chapter-merge detection and the real tagger's
 * format check on real temp folders. The merge itself, chapter analysis and
 * duration probing are replaced so no ffmpeg is needed.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const configState = vi.hoisted(() => ({ values: new Map<string, string>() }));

vi.mock('@/lib/db', () => ({
  prisma: {
    configuration: {
      findUnique: vi.fn(async ({ where: { key } }: { where: { key: string } }) => {
        const value = configState.values.get(key);
        return value !== undefined ? { value } : null;
      }),
    },
  },
}));

vi.mock('@/lib/utils/metadata-tagger', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/utils/metadata-tagger')>();
  return {
    ...real,
    checkFfmpegAvailable: vi.fn(async () => true),
    addMp4FreeformTags: vi.fn(async () => ({ written: false })),
    // The real tagger: its format check answers before any ffmpeg call for these formats
    tagMultipleFiles: vi.fn(real.tagMultipleFiles),
  };
});

vi.mock('@/lib/utils/audio-duration', () => ({ probeStreamDurationMs: vi.fn(async () => 60000) }));

vi.mock('@/lib/utils/chapter-merger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/chapter-merger')>()),
  // detectChapterFiles stays real: it decides whether a merge is attempted
  estimateOutputSize: vi.fn(async () => 1),
  checkDiskSpace: vi.fn(async () => null),
  analyzeChapterFiles: vi.fn(async (files: string[]) =>
    files.map((p) => ({ path: p, filename: path.basename(p), duration: 30000, chapterTitle: 'Chapter' }))),
  mergeChapters: vi.fn(async (_chapters: unknown, options: { outputPath: string }) => {
    const nodeFs = await import('fs');
    nodeFs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
    nodeFs.writeFileSync(options.outputPath, 'merged-m4b');
    return { success: true, outputPath: options.outputPath, durationVerified: true };
  }),
}));

import { mergeChapters } from '@/lib/utils/chapter-merger';
import { tagMultipleFiles } from '@/lib/utils/metadata-tagger';
import { FileOrganizer } from '@/lib/utils/file-organizer';

let root: string;
let media: string;

function source(names: string[]): string {
  const dir = path.join(root, 'downloads', 'Book');
  fs.mkdirSync(dir, { recursive: true });
  names.forEach((name) => fs.writeFileSync(path.join(dir, name), `audio-${name}`));
  return dir;
}

function placed(): string[] {
  const target = path.join(media, 'Author', 'Book');
  return fs.existsSync(target) ? fs.readdirSync(target).sort() : [];
}

async function organize(dir: string) {
  return new FileOrganizer(media, path.join(root, 'tmp')).organize(dir, { title: 'Book', author: 'Author' }, '{author}/{title}');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-org-formats-')));
  media = path.join(root, 'media');
  configState.values.clear();
  configState.values.set('chapter_merging_enabled', 'true');
  configState.values.set('metadata_tagging_enabled', 'true');
  vi.mocked(mergeChapters).mockClear();
  vi.mocked(tagMultipleFiles).mockClear();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('an Opus-only book imports like an Ogg-only book', () => {
  it.each([['.opus'], ['.ogg']])('%s chapters: found, no merge attempted, tagging skipped per file, import succeeds', async (ext) => {
    const names = [`01${ext}`, `02${ext}`, `03${ext}`];
    const result = await organize(source(names));
    expect(result.success).toBe(true);
    expect(result.inventory?.files.map((f) => path.basename(f))).toEqual(names);
    expect(mergeChapters).not.toHaveBeenCalled();
    expect(tagMultipleFiles).toHaveBeenCalledTimes(1);
    const tagged = await vi.mocked(tagMultipleFiles).mock.results[0].value;
    expect(tagged.map((r: { success: boolean; error?: string }) => [r.success, r.error])).toEqual(
      names.map(() => [false, `Unsupported file format: ${ext}`]));
    expect(result.errors).toEqual(['Failed to tag 3 file(s) with metadata']);
    expect(placed()).toEqual(names);
  });

  it('a single .opus file is found and placed', async () => {
    const result = await organize(path.join(source(['Book.opus']), 'Book.opus'));
    expect(result.success).toBe(true);
    expect(placed()).toEqual(['Book.opus']);
  });
});

describe('an AAC-only book', () => {
  it('3+ .aac chapters are merged (.aac is a merge format)', async () => {
    configState.values.set('metadata_tagging_enabled', 'false');
    const result = await organize(source(['01.aac', '02.aac', '03.aac']));
    expect(result.success).toBe(true);
    expect(mergeChapters).toHaveBeenCalledTimes(1);
    expect(placed()).toEqual(['Book.m4b']);
  });

  it('unmerged .aac files are placed with tagging skipped per file', async () => {
    const result = await organize(source(['01.aac', '02.aac']));
    expect(result.success).toBe(true);
    expect(mergeChapters).not.toHaveBeenCalled();
    const tagged = await vi.mocked(tagMultipleFiles).mock.results[0].value;
    expect(tagged.every((r: { success: boolean; error?: string }) => !r.success && r.error === 'Unsupported file format: .aac')).toBe(true);
    expect(placed()).toEqual(['01.aac', '02.aac']);
  });
});

describe('a download that mixes formats follows the existing mixed-format rule', () => {
  beforeEach(() => configState.values.set('metadata_tagging_enabled', 'false'));

  it.each([['sample.mp3'], ['sample.opus'], ['sample.aac']])('a .m4b with a stray %s: both are placed, as for an .mp3 sample', async (stray) => {
    const result = await organize(source(['Book.m4b', stray]));
    expect(result.success).toBe(true);
    expect(mergeChapters).not.toHaveBeenCalled();
    expect(placed()).toEqual(['Book.m4b', stray].sort());
  });

  it.each([['sample.ogg'], ['sample.opus'], ['sample.aac']])('.mp3 chapters with a stray %s: merge skipped (mixed formats), all placed', async (stray) => {
    const names = ['01.mp3', '02.mp3', '03.mp3', stray];
    const result = await organize(source(names));
    expect(result.success).toBe(true);
    expect(mergeChapters).not.toHaveBeenCalled();
    expect(placed()).toEqual([...names].sort());
  });

  it('.mp3 chapters alone are merged (reference for the rows above)', async () => {
    const result = await organize(source(['01.mp3', '02.mp3', '03.mp3']));
    expect(result.success).toBe(true);
    expect(mergeChapters).toHaveBeenCalledTimes(1);
    expect(placed()).toEqual(['Book.m4b']);
  });
});

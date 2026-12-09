/**
 * Component: File Organization Temp Names Per Run Tests (real filesystem)
 * Documentation: documentation/phase3/file-organization.md
 *
 * The real organizer and tagger on real temp folders. The chapter merge and
 * ffmpeg are replaced; a gate holds every mocked ffmpeg/merge until all the
 * runs of a test have written their output, so two runs are in flight together.
 */

import * as fs from 'fs';
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const configState = vi.hoisted(() => ({ values: new Map<string, string>() }));
const logs = vi.hoisted(() => [] as Array<{ level: string; message: string }>);
/** Every mocked merge/ffmpeg write waits here until `expected` writers have arrived. */
const gate = vi.hoisted(() => {
  const state = { expected: 1, arrived: 0, waiters: [] as Array<() => void> };
  return {
    state,
    reset(expected: number) {
      state.expected = expected;
      state.arrived = 0;
      state.waiters = [];
    },
    async arrive() {
      state.arrived++;
      if (state.arrived >= state.expected) {
        state.waiters.splice(0).forEach((release) => release());
        return;
      }
      await new Promise<void>((resolve) => state.waiters.push(resolve));
    },
  };
});
/** What each mocked chapter merge does after writing its marker. */
const mergeState = vi.hoisted(() => ({
  outputs: [] as string[],
  result: 'success' as 'success' | 'failure',
  extra: null as ((runDir: string) => void) | null,
}));
const ffmpegOutputs = vi.hoisted(() => [] as string[]);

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

vi.mock('@/lib/utils/logger', () => {
  const make = () => ({
    info: vi.fn(async (message: string) => { logs.push({ level: 'info', message }); }),
    warn: vi.fn(async (message: string) => { logs.push({ level: 'warn', message }); }),
    error: vi.fn(async (message: string) => { logs.push({ level: 'error', message }); }),
    debug: vi.fn(),
  });
  return { RMABLogger: { create: vi.fn(make), forJob: vi.fn(make) } };
});

// ffmpeg: write every `-metadata` value given into the output (the last argument), then wait at the gate
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = vi.fn((file: string, args: string[], options: unknown, callback?: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (e: Error | null, out: string, err: string) => void;
    const output = args.at(-1) ?? '';
    if (file !== 'ffmpeg' || args.includes('-version') || !args.includes('-i')) {
      cb(null, '', '');
      return;
    }
    const values = args.flatMap((a, i) => (args[i - 1] === '-metadata' ? [a] : []));
    fs.writeFileSync(output, values.join('\n'));
    ffmpegOutputs.push(output);
    void gate.arrive().then(() => cb(null, '', ''));
  });
  return { ...actual, execFile };
});

vi.mock('@/lib/utils/mp4-freeform-tags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/mp4-freeform-tags')>()),
  addFreeformTags: vi.fn(async () => ({ written: false })),
}));

vi.mock('@/lib/utils/chapter-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/chapter-guard')>()),
  checkTaggedChapters: vi.fn(async () => ({ outcome: 'kept' })),
}));

vi.mock('@/lib/utils/audio-duration', () => ({ probeStreamDurationMs: vi.fn(async () => 60000) }));

vi.mock('@/lib/utils/chapter-merger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils/chapter-merger')>();
  return {
    ...actual,
    detectChapterFiles: vi.fn(async () => true),
    estimateOutputSize: vi.fn(async () => 1),
    checkDiskSpace: vi.fn(async () => null),
    analyzeChapterFiles: vi.fn(async (files: string[]) =>
      files.map((p) => ({ path: p, filename: path.basename(p), duration: 30000, chapterTitle: 'Chapter' }))
    ),
    // Writes this run's marker (its narrator) to the output path it was given
    mergeChapters: vi.fn(async (_chapters: unknown, options: { outputPath: string; narrator?: string }) => {
      fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
      fs.writeFileSync(options.outputPath, `merged for ${options.narrator}`);
      mergeState.outputs.push(options.outputPath);
      mergeState.extra?.(path.dirname(options.outputPath));
      await gate.arrive();
      if (mergeState.result === 'failure') return { success: false, error: 'validation failed' };
      return { success: true, outputPath: options.outputPath, totalDuration: 60000, actualDuration: 60000, durationVerified: true };
    }),
  };
});

import { checkDiskSpace } from '@/lib/utils/chapter-merger';
import { FileOrganizer } from '@/lib/utils/file-organizer';

let root: string;
let media: string;
let temp: string;
let download: string;

const RUN_DIR = /^merge-[A-Za-z0-9]{1,8}-[A-Za-z0-9]{6}$/;
const TAG_COPY = /^\.rmab-tag-[0-9a-f]{12}-[0-9a-f]{8}\.tmp$/;

function write(file: string, data: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

/** Back-date a folder and everything directly in it past the stale age (24 h). */
function age(dir: string) {
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), old, old);
  fs.utimesSync(dir, old, old);
}

/** A file where the author folder goes: creating the target folder throws after merge and tagging. */
const blockAuthorFolder = () => write(path.join(media, 'Author'), 'a file where the author folder goes');

/** One edition: same title, its own narrator, ASIN and job. */
function organize(source: string, edition: 'A' | 'B') {
  const organizer = new FileOrganizer(media, temp);
  return organizer.organize(
    source,
    { title: 'Book', author: 'Author', narrator: `Narrator ${edition}`, asin: `B0EDITION${edition}` },
    '{author}/{title} {asin}',
    { jobId: `job-${edition.toLowerCase()}`, context: 'test' },
  );
}

const libraryFile = (edition: 'A' | 'B', name = 'Book.m4b') => path.join(media, 'Author', `Book B0EDITION${edition}`, name);
const warnings = () => logs.filter((l) => l.level === 'warn').map((l) => l.message);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-run-temp-')));
  media = path.join(root, 'media');
  temp = path.join(root, 'tmp');
  download = path.join(root, 'downloads', 'Book.Shared');
  configState.values.clear();
  configState.values.set('chapter_merging_enabled', 'true');
  configState.values.set('metadata_tagging_enabled', 'false');
  logs.length = 0;
  gate.reset(1);
  mergeState.outputs = [];
  mergeState.result = 'success';
  mergeState.extra = null;
  ffmpegOutputs.length = 0;
  vi.mocked(checkDiskSpace).mockClear().mockImplementation(async () => null);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('two organize runs of the same title at once', () => {
  it('chapter merge: each run merges into its own folder under TEMP_DIR and places its own file', async () => {
    write(path.join(download, 'Part 1.mp3'), 'one');
    write(path.join(download, 'Part 2.mp3'), 'two');
    gate.reset(2);

    const [a, b] = await Promise.all([organize(download, 'A'), organize(download, 'B')]);

    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(fs.readFileSync(libraryFile('A'), 'utf8')).toBe('merged for Narrator A');
    expect(fs.readFileSync(libraryFile('B'), 'utf8')).toBe('merged for Narrator B');
    const [outA, outB] = mergeState.outputs;
    expect(outA).not.toBe(outB);
    for (const out of [outA, outB]) {
      expect(path.basename(out)).toBe('Book.m4b');
      expect(path.dirname(path.dirname(out))).toBe(temp);
      expect(path.basename(path.dirname(out))).toMatch(RUN_DIR);
    }
  });

  it('tagging one shared single-file download: each run tags its own copy beside the source', async () => {
    configState.values.set('metadata_tagging_enabled', 'true');
    const source = write(path.join(download, 'Book.m4b'), 'original');
    gate.reset(2);

    const [a, b] = await Promise.all([organize(source, 'A'), organize(source, 'B')]);

    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    const libA = fs.readFileSync(libraryFile('A'), 'utf8');
    const libB = fs.readFileSync(libraryFile('B'), 'utf8');
    expect(libA).toContain('Narrator A');
    expect(libA).not.toContain('Narrator B');
    expect(libB).toContain('Narrator B');
    expect(libB).not.toContain('Narrator A');
    expect(ffmpegOutputs).toHaveLength(2);
    expect(new Set(ffmpegOutputs).size).toBe(2);
    for (const out of ffmpegOutputs) {
      expect(path.dirname(out)).toBe(download);
      expect(path.basename(out)).toMatch(TAG_COPY);
    }
    expect(fs.readdirSync(download)).toEqual(['Book.m4b']);
    expect(fs.readFileSync(source, 'utf8')).toBe('original');
  });

  it('a 250-byte source name still tags (the copy name is bounded)', async () => {
    configState.values.set('metadata_tagging_enabled', 'true');
    const name = `${'x'.repeat(246)}.m4b`;
    expect(Buffer.byteLength(name)).toBe(250);
    const source = write(path.join(download, name), 'original');

    const result = await organize(source, 'A');

    expect(result.success).toBe(true);
    expect(fs.readFileSync(libraryFile('A', name), 'utf8')).toContain('Narrator A');
    expect(path.basename(ffmpegOutputs[0])).toMatch(TAG_COPY);
    expect(fs.readdirSync(download)).toEqual([name]);
  });
});

describe('tagged copies beside the download when an import throws', () => {
  it('a retry after a failed attempt leaves no copy from either attempt', async () => {
    configState.values.set('metadata_tagging_enabled', 'true');
    const source = write(path.join(download, 'Book.m4b'), 'original');
    const blocker = blockAuthorFolder();

    const first = await organize(source, 'A');
    expect(first.success).toBe(false);

    fs.unlinkSync(blocker);
    const second = await organize(source, 'A');

    expect(second.success).toBe(true);
    expect(fs.readFileSync(libraryFile('A'), 'utf8')).toContain('Narrator A');
    expect(ffmpegOutputs).toHaveLength(2);
    expect(new Set(ffmpegOutputs).size).toBe(2);
    expect(ffmpegOutputs.every((out) => path.dirname(out) === download)).toBe(true);
    expect(fs.readdirSync(download)).toEqual(['Book.m4b']);
    expect(fs.readFileSync(source, 'utf8')).toBe('original');
  });
});

describe("a run's merge folder", () => {
  /** Things in TEMP_DIR that are not this run's: none of them may change. */
  function seedTemp() {
    write(path.join(temp, 'merge-other-abc123', 'keep.txt'), 'other run');
    write(path.join(temp, 'Book.m4b'), 'root level');
    write(path.join(temp, 'kindle-fix-x', 'book.epub'), 'ebook fix');
  }
  function expectSeedsUntouched() {
    expect(fs.readFileSync(path.join(temp, 'merge-other-abc123', 'keep.txt'), 'utf8')).toBe('other run');
    expect(fs.readFileSync(path.join(temp, 'Book.m4b'), 'utf8')).toBe('root level');
    expect(fs.readFileSync(path.join(temp, 'kindle-fix-x', 'book.epub'), 'utf8')).toBe('ebook fix');
  }
  const runDirs = () => fs.readdirSync(temp).filter((name) => RUN_DIR.test(name) && name !== 'merge-other-abc123');

  beforeEach(() => {
    write(path.join(download, 'Part 1.mp3'), 'one');
    write(path.join(download, 'Part 2.mp3'), 'two');
    seedTemp();
  });

  it('is removed after a successful import (tagging on: the merged file and its tagged copy)', async () => {
    configState.values.set('metadata_tagging_enabled', 'true');

    const result = await organize(download, 'A');

    expect(result.success).toBe(true);
    expect(fs.readFileSync(libraryFile('A'), 'utf8')).toContain('Narrator A');
    expect(ffmpegOutputs).toEqual([`${mergeState.outputs[0]}.tmp`]);
    expect(fs.existsSync(path.dirname(mergeState.outputs[0]))).toBe(false);
    expect(runDirs()).toEqual([]);
    expectSeedsUntouched();
  });

  it('is removed after a failed merge, with what the merge left in it', async () => {
    mergeState.result = 'failure';
    mergeState.extra = (runDir) => write(path.join(runDir, 'concat_1234.txt'), "file 'x'");

    const result = await organize(download, 'A');

    expect(result.success).toBe(true);
    expect(result.errors.join(' ')).toContain('Chapter merge failed');
    expect(fs.readdirSync(path.dirname(libraryFile('A'))).sort()).toEqual(['Part 1.mp3', 'Part 2.mp3']);
    expect(runDirs()).toEqual([]);
    expectSeedsUntouched();
  });

  it.each([
    ['after the merge and tagging the merged file', 'success', 1],
    ['after tagging the unmerged files (the merge failed)', 'failure', 2],
  ] as const)('is removed when the import throws %s, and no tagged copy is left beside the download', async (_label, outcome, tagged) => {
    configState.values.set('metadata_tagging_enabled', 'true');
    mergeState.result = outcome;
    blockAuthorFolder();

    const result = await organize(download, 'A');

    expect(result.success).toBe(false);
    expect(mergeState.outputs).toHaveLength(1);
    expect(ffmpegOutputs).toHaveLength(tagged);
    expect(fs.readdirSync(download).sort()).toEqual(['Part 1.mp3', 'Part 2.mp3']);
    expect(runDirs()).toEqual([]);
    expectSeedsUntouched();
  });

  it('a symlink in it is never followed: its target stays, and so does the folder, with a warning', async (ctx) => {
    const outside = write(path.join(root, 'outside', 'precious.m4b'), 'outside the run folder');
    let linked = true;
    mergeState.extra = (runDir) => {
      try {
        fs.symlinkSync(outside, path.join(runDir, 'Book.m4b.tmp'));
        fs.symlinkSync(path.dirname(outside), path.join(runDir, 'outside-dir'), 'dir');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        linked = false; // this host refuses symlinks (Windows without the privilege)
      }
    };

    const result = await organize(download, 'A');
    if (!linked) ctx.skip();

    expect(result.success).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside the run folder');
    const runDir = path.dirname(mergeState.outputs[0]);
    expect(fs.readdirSync(runDir).sort()).toEqual(['Book.m4b.tmp', 'outside-dir']);
    expect(warnings()).toContain(`Left merge temp folder ${runDir}: it holds files a merge does not write`);
    expectSeedsUntouched();
  });

  it('an unknown file in it: a warning, no throw, and the same import', async () => {
    mergeState.extra = (runDir) => write(path.join(runDir, 'stray.bin'), 'not a merge file');

    const result = await organize(download, 'A');

    expect(result.success).toBe(true);
    expect(fs.readFileSync(libraryFile('A'), 'utf8')).toBe('merged for Narrator A');
    const runDir = path.dirname(mergeState.outputs[0]);
    expect(fs.readdirSync(runDir)).toEqual(['stray.bin']);
    expect(warnings()).toContain(`Left merge temp folder ${runDir}: it holds files a merge does not write`);
    expectSeedsUntouched();
  });

  it('the disk check reads TEMP_DIR itself, and the library name carries no run token (rename off)', async () => {
    const result = await organize(download, 'A');

    expect(result.success).toBe(true);
    expect(vi.mocked(checkDiskSpace).mock.calls).toEqual([[temp]]);
    expect(fs.readdirSync(path.dirname(libraryFile('A')))).toEqual(['Book.m4b']);
  });

  it('stale run folders are swept, and a missing TEMP_DIR created, before the disk check reads it', async () => {
    const stale = path.join(temp, 'merge-old-aaaaaa');
    write(path.join(stale, 'Book.m4b'), 'left by a cut run');
    age(stale);
    const atCheck: Array<{ tempExists: boolean; staleExists: boolean }> = [];
    vi.mocked(checkDiskSpace).mockImplementation(async () => {
      atCheck.push({ tempExists: fs.existsSync(temp), staleExists: fs.existsSync(stale) });
      return null;
    });

    const swept = await organize(download, 'A');
    fs.rmSync(temp, { recursive: true, force: true });
    const created = await organize(download, 'B');

    expect(swept.success).toBe(true);
    expect(created.success).toBe(true);
    expect(atCheck).toEqual([
      { tempExists: true, staleExists: false },
      { tempExists: true, staleExists: false },
    ]);
  });

  it('a TEMP_DIR that cannot be created: the files are imported unmerged, and the disk check is not asked', async () => {
    fs.rmSync(temp, { recursive: true, force: true });
    const realMkdir = fsp.mkdir.bind(fsp);
    vi.spyOn(fsp, 'mkdir').mockImplementation((async (dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (path.resolve(String(dir)) === temp) throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
      return realMkdir(dir, options);
    }) as typeof fsp.mkdir);

    const result = await organize(download, 'A');

    expect(result.success).toBe(true);
    expect(mergeState.outputs).toEqual([]);
    expect(checkDiskSpace).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.dirname(libraryFile('A'))).sort()).toEqual(['Part 1.mp3', 'Part 2.mp3']);
    expect(result.errors).toContain('Chapter merging error: EACCES: permission denied, mkdir');
  });

  it('a folder that cannot be created: the files are imported unmerged', async () => {
    vi.spyOn(fsp, 'mkdtemp').mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied, mkdtemp'), { code: 'EACCES' }));

    const result = await organize(download, 'A');

    expect(result.success).toBe(true);
    expect(mergeState.outputs).toEqual([]);
    expect(fs.readdirSync(path.dirname(libraryFile('A'))).sort()).toEqual(['Part 1.mp3', 'Part 2.mp3']);
    expect(result.errors).toContain('Chapter merging error: EACCES: permission denied, mkdtemp');
    expect(logs).toContainEqual({ level: 'error', message: 'Chapter merging error: EACCES: permission denied, mkdtemp' });
    expect(runDirs()).toEqual([]);
  });
});

/**
 * Component: Organize Run Temp Names Tests (real filesystem)
 * Documentation: documentation/phase3/file-organization.md
 */

import * as fs from 'fs';
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/utils/logger', () => {
  const make = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
  return { RMABLogger: { create: vi.fn(make), forJob: vi.fn(make) } };
});

import { partialNameHash } from '@/lib/utils/copy-file';
import {
  createMergeRunDir,
  MERGE_RUN_DIR_PATTERN,
  prepareMergeTempDir,
  removeMergeRunDir,
  removeTagCopies,
  safeJobId8,
  tagCopyPathFor,
  tagCopyPaths,
  TAG_COPY_PATTERN,
} from '@/lib/utils/organize-run-temp';

let root: string;
let temp: string;

const DAY_AND_AN_HOUR_AGO = new Date(Date.now() - 25 * 60 * 60 * 1000);

function write(file: string, data = 'x'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

/** Back-date a file, or a folder and everything directly in it, past the stale age. */
function age(target: string) {
  if (fs.lstatSync(target).isDirectory()) {
    for (const name of fs.readdirSync(target)) fs.utimesSync(path.join(target, name), DAY_AND_AN_HOUR_AGO, DAY_AND_AN_HOUR_AGO);
  }
  fs.utimesSync(target, DAY_AND_AN_HOUR_AGO, DAY_AND_AN_HOUR_AGO);
}

/** A symlink, or false when this host refuses to create one (Windows without the privilege). */
function trySymlink(target: string, link: string, type?: 'dir'): boolean {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

/** A run folder as the organizer makes one: TEMP_DIR prepared, then mkdtemp. */
async function newRunDir(): Promise<string> {
  await prepareMergeTempDir(temp, 0o775);
  return createMergeRunDir(temp, 'job');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-run-temp-unit-')));
  temp = path.join(root, 'tmp');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('safeJobId8', () => {
  it.each([
    ['cmabc123-def4-5678', 'cmabc123'],
    ['a/b..c', 'abc'],
    ['../../etc', 'etc'],
    ['', 'run'],
    [undefined, 'run'],
    ['---', 'run'],
  ])('%s -> %s', (jobId, expected) => {
    expect(safeJobId8(jobId)).toBe(expected);
  });
});

describe('prepareMergeTempDir and createMergeRunDir', () => {
  it('creates TEMP_DIR when missing, then a new folder per call, named for the job', async () => {
    await prepareMergeTempDir(temp, 0o775);
    expect(fs.lstatSync(temp).isDirectory()).toBe(true);
    const a = await createMergeRunDir(temp, 'job-1234567890');
    const b = await createMergeRunDir(temp, 'job-1234567890');

    expect(a).not.toBe(b);
    for (const dir of [a, b]) {
      expect(path.dirname(dir)).toBe(temp);
      expect(path.basename(dir)).toMatch(MERGE_RUN_DIR_PATTERN);
      expect(path.basename(dir).startsWith('merge-job12345-')).toBe(true);
      expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    }
  });

  it('removes stale run folders only: real folders with the exact name whose contents are all over 24 h old', async () => {
    const stale = path.join(temp, 'merge-old-aaaaaa');
    write(path.join(stale, 'Book.m4b'));
    write(path.join(stale, 'Book.m4b.tmp'));
    write(path.join(stale, 'concat_1700000000000.txt'));
    write(path.join(stale, `.rmab-partial-${partialNameHash('Book.m4b')}-0123456789abcdef.part`));
    age(stale);
    const fresh = path.join(temp, 'merge-new-bbbbbb');
    write(path.join(fresh, 'Book.m4b'));
    const freshInside = path.join(temp, 'merge-mix-cccccc');
    write(path.join(freshInside, 'Book.m4b'));
    age(freshInside);
    write(path.join(freshInside, 'Book.m4b.tmp')); // still being written
    fs.utimesSync(freshInside, DAY_AND_AN_HOUR_AGO, DAY_AND_AN_HOUR_AGO);
    const otherName = path.join(temp, 'merge-x');
    write(path.join(otherName, 'Book.m4b'));
    age(otherName);
    const plainFile = write(path.join(temp, 'merge-fil-dddddd'));
    age(plainFile);
    const unknownInside = path.join(temp, 'merge-unk-eeeeee');
    write(path.join(unknownInside, 'notes.txt'));
    age(unknownInside);

    const log = logger();
    await prepareMergeTempDir(temp, 0o775, log as never);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readdirSync(fresh)).toEqual(['Book.m4b']);
    expect(fs.readdirSync(freshInside).sort()).toEqual(['Book.m4b', 'Book.m4b.tmp']);
    expect(fs.readdirSync(otherName)).toEqual(['Book.m4b']);
    expect(fs.lstatSync(plainFile).isFile()).toBe(true);
    expect(fs.readdirSync(unknownInside)).toEqual(['notes.txt']);
    expect(log.warn).toHaveBeenCalledWith(`Left merge temp folder ${unknownInside}: it holds files a merge does not write`);
  });

  it('all or nothing: a stale run folder holding a known name and one unknown file is left exactly as it was', async () => {
    const mixed = path.join(temp, 'merge-mix-gggggg');
    write(path.join(mixed, 'Book.m4b'), 'merged');
    write(path.join(mixed, 'concat_1700000000000.txt'), 'list');
    write(path.join(mixed, 'notes.txt'), 'not a merge file');
    age(mixed);
    const before = fs.readdirSync(mixed).sort().map((name) => [name, fs.readFileSync(path.join(mixed, name), 'utf8')]);

    const log = logger();
    await prepareMergeTempDir(temp, 0o775, log as never);
    await prepareMergeTempDir(temp, 0o775, log as never);

    expect(fs.readdirSync(mixed).sort().map((name) => [name, fs.readFileSync(path.join(mixed, name), 'utf8')])).toEqual(before);
    // Reported once per process, not on every merge
    expect(log.warn.mock.calls).toEqual([[`Left merge temp folder ${mixed}: it holds files a merge does not write`]]);
  });

  it('all or nothing: a symlink named like a merged file keeps a stale run folder whole', async (ctx) => {
    const outside = write(path.join(root, 'outside', 'Book.m4b'), 'outside');
    const stale = path.join(temp, 'merge-lnk-hhhhhh');
    write(path.join(stale, 'Book.m4b'), 'merged');
    if (!trySymlink(outside, path.join(stale, 'Book.m4b.tmp'))) ctx.skip();
    age(stale);

    await prepareMergeTempDir(temp, 0o775);

    expect(fs.readdirSync(stale).sort()).toEqual(['Book.m4b', 'Book.m4b.tmp']);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside');
  });

  it('never follows a symlink named like a run folder', async (ctx) => {
    const target = path.join(root, 'elsewhere');
    write(path.join(target, 'Book.m4b'), 'keep me');
    age(target);
    fs.mkdirSync(temp, { recursive: true });
    const link = path.join(temp, 'merge-lnk-ffffff');
    if (!trySymlink(target, link, 'dir')) ctx.skip();

    await newRunDir();

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(target, 'Book.m4b'), 'utf8')).toBe('keep me');
  });
});

describe('removeMergeRunDir', () => {
  it('a run folder path that holds a plain file: nothing read or removed, a warning', async () => {
    fs.mkdirSync(temp, { recursive: true });
    const notAFolder = write(path.join(temp, 'merge-job-abcdef'), 'keep');
    const log = logger();

    await removeMergeRunDir(temp, notAFolder, 'Book.m4b', log as never);

    expect(fs.readFileSync(notAFolder, 'utf8')).toBe('keep');
    expect(log.warn.mock.calls).toEqual([[`Not removing ${notAFolder}: not a real folder`]]);
  });

  it('a run folder path that is a symlink to a folder: its target is never read, a warning', async (ctx) => {
    const target = path.join(root, 'elsewhere');
    write(path.join(target, 'Book.m4b'), 'keep me');
    fs.mkdirSync(temp, { recursive: true });
    const link = path.join(temp, 'merge-lnk-abcdef');
    if (!trySymlink(target, link, 'dir')) ctx.skip();
    const log = logger();

    await removeMergeRunDir(temp, link, 'Book.m4b', log as never);

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(target, 'Book.m4b'), 'utf8')).toBe('keep me');
    expect(log.warn.mock.calls).toEqual([[`Not removing ${link}: not a real folder`]]);
  });

  it('removes the merged file, its tagged copy, lists and partials, then the folder', async () => {
    const runDir = await newRunDir();
    write(path.join(runDir, 'Book.m4b'));
    write(path.join(runDir, 'Book.m4b.tmp'));
    write(path.join(runDir, 'chapters_1700000000000.txt'));
    write(path.join(runDir, `.rmab-partial-${partialNameHash('Book.m4b')}-0123456789abcdef.part`));

    await removeMergeRunDir(temp, runDir, 'Book.m4b');

    expect(fs.existsSync(runDir)).toBe(false);
    expect(fs.existsSync(temp)).toBe(true);
  });

  it('leaves another name ending in .m4b (only the run\'s own merged name is known)', async () => {
    const runDir = await newRunDir();
    write(path.join(runDir, 'Other.m4b'));
    const log = logger();

    await removeMergeRunDir(temp, runDir, 'Book.m4b', log as never);

    expect(fs.readdirSync(runDir)).toEqual(['Other.m4b']);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a folder outside TEMP_DIR', (dir: string) => path.join(dir, '..', 'merge-job-abcdef')],
    ['TEMP_DIR itself', (dir: string) => dir],
    ['a sibling with another name', (dir: string) => path.join(dir, 'kindle-fix-abcdef')],
    ['a nested folder', (dir: string) => path.join(dir, 'merge-job-abcdef', 'merge-job-abcdef')],
  ])('refuses %s: nothing is removed, a warning', async (_label, pick) => {
    const target = pick(temp);
    write(path.join(target, 'Book.m4b'), 'keep');
    const log = logger();

    await removeMergeRunDir(temp, target, 'Book.m4b', log as never);

    expect(fs.readFileSync(path.join(target, 'Book.m4b'), 'utf8')).toBe('keep');
    expect(log.warn).toHaveBeenCalledWith(`Not removing ${target}: not a merge temp folder of ${temp}`);
  });

  it('a folder already gone is not an error', async () => {
    const runDir = await newRunDir();
    fs.rmdirSync(runDir);
    const log = logger();

    await expect(removeMergeRunDir(temp, runDir, 'Book.m4b', log as never)).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('an entry removed by another cleanup between readdir and lstat', () => {
  /** `file` disappears just before lstat reads it for the `onCall`th time. */
  function vanishBeforeLstat(file: string, onCall: number) {
    const realLstat = fsp.lstat.bind(fsp);
    let calls = 0;
    vi.spyOn(fsp, 'lstat').mockImplementation((async (target: fs.PathLike) => {
      if (path.resolve(String(target)) === file && ++calls === onCall) fs.rmSync(file, { force: true });
      return realLstat(target);
    }) as typeof fsp.lstat);
  }

  it("this run's folder: still removed, no warning", async () => {
    const runDir = await newRunDir();
    const merged = write(path.join(runDir, 'Book.m4b'));
    write(path.join(runDir, 'Book.m4b.tmp'));
    vanishBeforeLstat(merged, 1);
    const log = logger();

    await removeMergeRunDir(temp, runDir, 'Book.m4b', log as never);

    expect(fs.existsSync(runDir)).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['the age check', 1],
    ['the removal', 2],
  ])('a stale folder, gone during %s: still removed, no warning', async (_label, onCall) => {
    const stale = path.join(temp, 'merge-old-aaaaaa');
    const merged = write(path.join(stale, 'Book.m4b'));
    write(path.join(stale, 'Book.m4b.tmp'));
    age(stale);
    vanishBeforeLstat(merged, onCall);
    const log = logger();

    await prepareMergeTempDir(temp, 0o775, log as never);

    expect(fs.existsSync(stale)).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('removeTagCopies', () => {
  it('removes the given tagged copies: regular files with a tagged-copy name only; one already gone is fine', async () => {
    const dir = path.join(root, 'dl');
    const source = write(path.join(dir, 'Book.m4b'), 'original');
    const copy = write(await tagCopyPathFor(source), 'tagged');
    const gone = await tagCopyPathFor(source);
    const otherName = write(path.join(dir, 'Book.m4b.tmp'), 'not a tagged copy');
    const folder = path.join(dir, `.rmab-tag-${partialNameHash('Book.m4b')}-01234567.tmp`);
    fs.mkdirSync(folder);
    const log = logger();

    await removeTagCopies([copy, gone, otherName, source, folder], log as never);

    expect(fs.existsSync(copy)).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(folder), 'Book.m4b', 'Book.m4b.tmp'].sort());
    expect(fs.readFileSync(source, 'utf8')).toBe('original');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('a symlink with a tagged-copy name stays, and so does what it points to', async (ctx) => {
    const dir = path.join(root, 'dl');
    const source = write(path.join(dir, 'Book.m4b'), 'original');
    const link = await tagCopyPathFor(source);
    if (!trySymlink(source, link)) ctx.skip();

    await removeTagCopies([link]);

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(source, 'utf8')).toBe('original');
  });
});

describe('tagged copy names beside a download file', () => {
  it('a hidden, bounded name in the source folder, new on every call', async () => {
    const source = write(path.join(root, 'dl', `${'Ж'.repeat(125)}.m4b`));
    const a = await tagCopyPathFor(source);
    const b = await tagCopyPathFor(source);

    expect(a).not.toBe(b);
    for (const copy of [a, b]) {
      expect(path.dirname(copy)).toBe(path.dirname(source));
      expect(path.basename(copy)).toMatch(TAG_COPY_PATTERN);
      expect(path.basename(copy)).toMatch(new RegExp(`^\\.rmab-tag-${partialNameHash(path.basename(source))}-`));
      expect(Buffer.byteLength(path.basename(copy))).toBeLessThanOrEqual(40);
      expect(path.basename(copy)).not.toMatch(/^\.rmab-partial-/);
    }
  });

  it("removes this source's copies over 24 h old, nothing else", async () => {
    const dir = path.join(root, 'dl');
    const source = write(path.join(dir, 'Book.m4b'));
    const hash = partialNameHash('Book.m4b');
    const old = write(path.join(dir, `.rmab-tag-${hash}-00000001.tmp`));
    age(old);
    const fresh = write(path.join(dir, `.rmab-tag-${hash}-00000002.tmp`));
    const otherSource = write(path.join(dir, `.rmab-tag-${partialNameHash('Other.m4b')}-00000003.tmp`));
    age(otherSource);
    const notOurs = write(path.join(dir, 'Book.m4b.tmp'));
    age(notOurs);

    await tagCopyPathFor(source);

    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(otherSource)).toBe(true);
    expect(fs.existsSync(notOurs)).toBe(true);
  });

  it("the merged file's copy is `${merged}.tmp` in its run folder; download files get their own names", async () => {
    const merged = path.join(temp, 'merge-job-abcdef', 'Book.m4b');
    const source = write(path.join(root, 'dl', 'Part 1.mp3'));

    const [mergedCopy, sourceCopy] = await tagCopyPaths([merged, source], merged);

    expect(mergedCopy).toBe(`${merged}.tmp`);
    expect(path.dirname(sourceCopy)).toBe(path.dirname(source));
    expect(path.basename(sourceCopy)).toMatch(TAG_COPY_PATTERN);
  });
});

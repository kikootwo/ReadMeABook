/**
 * Component: Organize Run Temp Names Tests (real filesystem)
 * Documentation: documentation/phase3/file-organization.md
 */

import * as fs from 'fs';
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
  removeMergeRunDir,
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

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-run-temp-unit-')));
  temp = path.join(root, 'tmp');
});

afterEach(() => {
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

describe('createMergeRunDir', () => {
  it('creates TEMP_DIR when missing and a new folder per call, named for the job', async () => {
    const a = await createMergeRunDir(temp, 'job-1234567890', 0o775);
    const b = await createMergeRunDir(temp, 'job-1234567890', 0o775);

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
    const runDir = await createMergeRunDir(temp, 'job', 0o775, log as never);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readdirSync(fresh)).toEqual(['Book.m4b']);
    expect(fs.readdirSync(freshInside).sort()).toEqual(['Book.m4b', 'Book.m4b.tmp']);
    expect(fs.readdirSync(otherName)).toEqual(['Book.m4b']);
    expect(fs.lstatSync(plainFile).isFile()).toBe(true);
    expect(fs.readdirSync(unknownInside)).toEqual(['notes.txt']);
    expect(log.warn).toHaveBeenCalledWith(`Left merge temp folder ${unknownInside}: it holds files a merge does not write`);
    expect(fs.existsSync(runDir)).toBe(true);
  });

  it('never follows a symlink named like a run folder', async (ctx) => {
    const target = path.join(root, 'elsewhere');
    write(path.join(target, 'Book.m4b'), 'keep me');
    age(target);
    fs.mkdirSync(temp, { recursive: true });
    const link = path.join(temp, 'merge-lnk-ffffff');
    if (!trySymlink(target, link, 'dir')) ctx.skip();

    await createMergeRunDir(temp, 'job', 0o775);

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(target, 'Book.m4b'), 'utf8')).toBe('keep me');
  });
});

describe('removeMergeRunDir', () => {
  it('removes the merged file, its tagged copy, lists and partials, then the folder', async () => {
    const runDir = await createMergeRunDir(temp, 'job', 0o775);
    write(path.join(runDir, 'Book.m4b'));
    write(path.join(runDir, 'Book.m4b.tmp'));
    write(path.join(runDir, 'chapters_1700000000000.txt'));
    write(path.join(runDir, `.rmab-partial-${partialNameHash('Book.m4b')}-0123456789abcdef.part`));

    await removeMergeRunDir(temp, runDir, 'Book.m4b');

    expect(fs.existsSync(runDir)).toBe(false);
    expect(fs.existsSync(temp)).toBe(true);
  });

  it('leaves another name ending in .m4b (only the run\'s own merged name is known)', async () => {
    const runDir = await createMergeRunDir(temp, 'job', 0o775);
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
    const runDir = await createMergeRunDir(temp, 'job', 0o775);
    fs.rmdirSync(runDir);
    const log = logger();

    await expect(removeMergeRunDir(temp, runDir, 'Book.m4b', log as never)).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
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

/**
 * Component: Organize Run Temp Names (a merge folder and tagged-copy names of its own per run)
 * Documentation: documentation/phase3/file-organization.md
 *
 * Two organize runs can import the same download or the same title at once.
 * Each chapter merge gets its own `mkdtemp` folder under TEMP_DIR, and each
 * tagged copy of a download file gets a random name beside its source, so no
 * run writes, reads or deletes a temp file of another run. Removal never
 * recurses, never follows a symlink and only touches names a merge writes.
 */

import fs from 'fs/promises';
import path from 'path';
import { randomBytes } from 'crypto';
import { PARTIAL_FILE_PATTERN, partialNameHash } from './copy-file';
import { TAG_TEMP_SUFFIX } from './path-component';
import { RMABLogger } from './logger';

const moduleLogger = RMABLogger.create('OrganizeRunTemp');

/** A leftover of a cut run is removed once it and everything in it are this old. */
export const STALE_RUN_TEMP_MS = 24 * 60 * 60 * 1000;

/** `merge-<job id, up to 8 letters/digits>-<mkdtemp's 6 characters>` */
export const MERGE_RUN_DIR_PATTERN = /^merge-[A-Za-z0-9]{1,8}-[A-Za-z0-9]{6}$/;

/** `.rmab-tag-<hash12(source name)>-<8 random hex>.tmp`: hidden, not audio, bounded length. */
export const TAG_COPY_PATTERN = /^\.rmab-tag-([0-9a-f]{12})-([0-9a-f]{8})\.tmp$/;

/** The merger's concat and chapter lists (removed by the merger, unless the run was cut). */
const MERGE_LIST_PATTERN = /^(concat|chapters)_\d+\.txt$/;
/** Names a stale run folder may hold besides lists and partials: the merged file and its tagged copy. */
const STALE_OUTPUT_PATTERN = /\.m4b(\.tmp)?$/;

type RunLogger = RMABLogger | null | undefined;

const warn = (logger: RunLogger, message: string) => (logger ?? moduleLogger).warn(message);
/** Into the job log when there is one (the module log keeps it at debug). */
const note = (logger: RunLogger, message: string) => (logger ? logger.info(message) : moduleLogger.debug(message));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The job id cut to `[A-Za-z0-9]{1,8}` for a folder name; `run` when there is none. */
export function safeJobId8(jobId?: string): string {
  return (jobId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'run';
}

/** True only for a folder named like a merge run folder whose parent is `tempDir`. */
export function isMergeRunDir(tempDir: string, runDir: string): boolean {
  return path.resolve(path.dirname(runDir)) === path.resolve(tempDir) && MERGE_RUN_DIR_PATTERN.test(path.basename(runDir));
}

/**
 * Create this run's merge folder under `tempDir` (created first if missing),
 * after removing stale run folders beside it. Throws when the folder cannot be
 * created; the caller then imports the files unmerged.
 */
export async function createMergeRunDir(tempDir: string, jobId: string | undefined, dirMode: number, logger?: RunLogger): Promise<string> {
  await fs.mkdir(tempDir, { recursive: true, mode: dirMode });
  await sweepStaleMergeRunDirs(tempDir, logger);
  const runDir = await fs.mkdtemp(path.join(tempDir, `merge-${safeJobId8(jobId)}-`));
  note(logger, `Merge temp folder: ${runDir}`);
  return runDir;
}

/**
 * Remove this run's merge folder: the merged file and its tagged copy
 * (`mergedName`), the merger's lists and partial files, each only when lstat
 * shows a regular file; then a non-recursive rmdir. Anything else in it stays,
 * with the folder, and a warning. Never throws.
 */
export async function removeMergeRunDir(tempDir: string, runDir: string, mergedName: string, logger?: RunLogger): Promise<void> {
  const known = new Set([mergedName, `${mergedName}${TAG_TEMP_SUFFIX}`]);
  await removeRunDir(tempDir, runDir, (name) => known.has(name), logger);
}

async function removeRunDir(tempDir: string, runDir: string, isOutput: (name: string) => boolean, logger: RunLogger): Promise<boolean> {
  if (!isMergeRunDir(tempDir, runDir)) {
    await warn(logger, `Not removing ${runDir}: not a merge temp folder of ${tempDir}`);
    return false;
  }
  try {
    for (const name of await fs.readdir(runDir)) {
      if (!isOutput(name) && !MERGE_LIST_PATTERN.test(name) && !PARTIAL_FILE_PATTERN.test(name)) continue;
      const file = path.join(runDir, name);
      if ((await fs.lstat(file)).isFile()) await fs.unlink(file);
    }
    await fs.rmdir(runDir);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && !(await exists(runDir))) return true;
    const why = code === 'ENOTEMPTY' || code === 'EEXIST' ? 'it holds files a merge does not write' : errorText(error);
    await warn(logger, `Left merge temp folder ${runDir}: ${why}`);
    return false;
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(file).then(() => true, () => false);
}

/** True when `file` and, for a folder, everything directly in it are older than the stale age. */
async function isStale(file: string, now: number): Promise<boolean> {
  const stat = await fs.lstat(file);
  if (now - stat.mtimeMs <= STALE_RUN_TEMP_MS) return false;
  if (!stat.isDirectory()) return true;
  for (const name of await fs.readdir(file)) {
    if (now - (await fs.lstat(path.join(file, name))).mtimeMs <= STALE_RUN_TEMP_MS) return false;
  }
  return true;
}

/**
 * Remove run folders a cut merge left in `tempDir`: real directories (by
 * lstat) named exactly like one, whose own mtime and every entry's are over
 * 24 h old, by the same rule as a run's own folder. Never throws.
 */
export async function sweepStaleMergeRunDirs(tempDir: string, logger?: RunLogger): Promise<void> {
  const now = Date.now();
  const names = await fs.readdir(tempDir).catch(() => [] as string[]);
  for (const name of names) {
    if (!MERGE_RUN_DIR_PATTERN.test(name)) continue;
    const runDir = path.join(tempDir, name);
    try {
      if (!(await fs.lstat(runDir)).isDirectory() || !(await isStale(runDir, now))) continue;
      if (await removeRunDir(tempDir, runDir, (entry) => STALE_OUTPUT_PATTERN.test(entry), logger)) {
        note(logger, `Removed a merge temp folder left by an earlier run: ${runDir}`);
      }
    } catch {
      // Raced with another run's sweep
    }
  }
}

/**
 * A new name for the tagged copy of `sourcePath`, in the source's folder.
 * Copies of the same source name over 24 h old (a cut run's) are removed first.
 */
export async function tagCopyPathFor(sourcePath: string): Promise<string> {
  const dir = path.dirname(sourcePath);
  const hash = partialNameHash(path.basename(sourcePath));
  await removeStaleTagCopies(dir, hash);
  return path.join(dir, `.rmab-tag-${hash}-${randomBytes(4).toString('hex')}${TAG_TEMP_SUFFIX}`);
}

/**
 * Where the tagger writes each file's tagged copy: `${merged}.tmp` inside the
 * run folder for this run's merged file, a new name beside the source otherwise.
 */
export async function tagCopyPaths(sources: string[], mergedFile: string | null): Promise<string[]> {
  const outputs: string[] = [];
  for (const source of sources) {
    outputs.push(source === mergedFile ? `${source}${TAG_TEMP_SUFFIX}` : await tagCopyPathFor(source));
  }
  return outputs;
}

async function removeStaleTagCopies(dir: string, hash: string): Promise<void> {
  const now = Date.now();
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (TAG_COPY_PATTERN.exec(name)?.[1] !== hash) continue;
    const file = path.join(dir, name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && now - stat.mtimeMs > STALE_RUN_TEMP_MS) await fs.unlink(file);
    } catch {
      // Raced with another run's cleanup
    }
  }
}

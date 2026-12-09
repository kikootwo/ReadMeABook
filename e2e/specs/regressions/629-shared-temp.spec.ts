/**
 * Component: E2E regression #629 (two organize runs of one title merge and tag in temp files of their own)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Two books with the same title and different ASINs are manual-imported from ONE generated
 * multi-file MP3 folder (cleanupSource false), chapter merging and tagging on. Book 1's merge
 * ffmpeg is held (216-merge-hold.ts) after a short run; book 2 is imported while it is held and
 * runs to the end. Book 1 is then released. Both must reach `downloaded` with a full-length
 * library m4b carrying their own title and ASIN, with no `merge-*` folder left in
 * /tmp/readmeabook and no `.tmp` copy under /downloads. Values are read first, then checked with
 * expect.soft, so a failing image still records every outcome. Exec bridge required; seeded fake
 * ASINs (no metadata lookup).
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, Rmab, stackExecSync, writeEvidence } from '../../lib/harness';
import { heldPid, holdNextMerge, release, step } from './216-merge-hold';
import {
  asApp, cleanup, eventsSince, fmtEvents, libraryFolder, libraryFiles, markJobs, psql, q, seedBook, sh, sqlStr,
  waitOrganized, withSettings,
} from './434-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);

const TITLE = 'E2E Shared Title 629';
const ASIN = { one: 'B0E2E62901', two: 'B0E2E62902' } as const;
const RUN = `run-${Date.now().toString(36)}`;
const SRC = `/downloads/e2e-629/${RUN}/Shared Title`;
const TRACK_SECONDS = [240, 250, 260]; // long enough that the held merge is still running after its short step
const TOTAL_SECONDS = TRACK_SECONDS.reduce((a, b) => a + b, 0);
const TEMP = '/tmp/readmeabook';

/** Three pink-noise MP3 chapters (so a re-encode fills its bitrate), owned by the app user. */
function genMp3Folder() {
  asApp([
    `mkdir -p ${q(SRC)}`,
    ...TRACK_SECONDS.map((s, i) =>
      `ffmpeg -nostdin -loglevel error -f lavfi -i ${q(`anoisesrc=d=${s}:c=pink:a=0.3:seed=${629 + i}`)} -ac 1 -ar 44100 -c:a libmp3lame -b:a 128k -y ${q(`${SRC}/Chapter ${String(i + 1).padStart(2, '0')}.mp3`)}`),
  ].join('\n'));
}

/** `ls` of TEMP_DIR: one line per entry, with the size of each file inside a merge folder. */
function tempListing(): string {
  return sh(`cd ${TEMP} 2>/dev/null || exit 0\nfor e in * .[!.]*; do [ -e "$e" ] || continue; echo "$e"; [ -d "$e" ] && for f in "$e"/* "$e"/.[!.]*; do [ -f "$f" ] && echo "  $(basename "$f") $(stat -c %s "$f")"; done; done; true`).trim();
}

function libraryM4b(asin: string): { file: string; duration: number; tags: Record<string, string> } | null {
  const folder = libraryFolder(asin);
  const m4b = libraryFiles(folder).find((f) => f.endsWith('.m4b'));
  if (!m4b) return null;
  const file = `${folder}/${m4b}`;
  const probe = JSON.parse(stackExecSync('rmab', ['ffprobe', '-v', 'error', '-print_format', 'json', '-show_entries', 'format=duration:format_tags', file]));
  const tags = Object.fromEntries(Object.entries(probe.format?.tags ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { file, duration: Number(probe.format?.duration), tags };
}

const RUN_DIR = /^merge-[A-Za-z0-9]{1,8}-[A-Za-z0-9]{6}$/;

/** tempListing() as entry -> { file in it -> size } (files at the top level map to {}). */
function parseListing(listing: string): Record<string, Record<string, number>> {
  const entries: Record<string, Record<string, number>> = {};
  let current = '';
  for (const line of listing.split(/\r?\n/).filter(Boolean)) {
    if (!line.startsWith('  ')) entries[(current = line)] = {};
    else if (current) {
      const at = line.lastIndexOf(' ');
      entries[current][line.slice(2, at)] = Number(line.slice(at + 1));
    }
  }
  return entries;
}

const requestStatus = (id: string) => psql(`select status from requests where id = ${sqlStr(id)}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.afterAll(() => {
  sh(`rm -rf ${q(`/downloads/e2e-629`)}`);
  cleanup([ASIN.one, ASIN.two]);
});

test('#629 two imports of one title from one folder: each merges and tags in its own temp files', async () => {
  test.setTimeout(12 * 60_000);
  const out: Record<string, unknown> = { title: TITLE, asins: ASIN, source: SRC };
  let pid = '';
  try {
    await withSettings({ chapter_merging_enabled: 'true', metadata_tagging_enabled: 'true', file_rename_enabled: 'false' }, async () => {
      genMp3Folder();
      const bookOne = seedBook(ASIN.one, TITLE);
      const bookTwo = seedBook(ASIN.two, TITLE);
      const rmab = await Rmab.loginAdmin();

      // Book 1: its merge ffmpeg is held after a short run
      const markOne = markJobs();
      holdNextMerge();
      const resOne = await rmab.raw('POST', '/api/admin/manual-import', { audiobookId: bookOne, folderPath: SRC, cleanupSource: false });
      const bodyOne = await resOne.json().catch(() => ({}));
      out.importOne = { status: resOne.status, body: bodyOne };
      expect(resOne.status, 'book 1 import accepted').toBe(200);
      pid = await heldPid();
      step(pid, 500);
      out.tempWhileOneHeld = tempListing();

      // Book 2: same folder, same title, runs to the end while book 1 is held
      const markTwo = markJobs();
      const resTwo = await rmab.raw('POST', '/api/admin/manual-import', { audiobookId: bookTwo, folderPath: SRC, cleanupSource: false });
      const bodyTwo = await resTwo.json().catch(() => ({}));
      out.importTwo = { status: resTwo.status, body: bodyTwo };
      out.organizedTwo = await waitOrganized(markTwo, bodyTwo.requestId, 300_000).catch((e) => String(e));
      out.tempAfterTwo = tempListing();
      out.statusOneWhileHeld = requestStatus(bodyOne.requestId);

      // Book 1 resumes
      release(pid);
      pid = '';
      out.organizedOne = await waitOrganized(markOne, bodyOne.requestId, 300_000).catch((e) => String(e));
      await sleep(2_000);

      out.status = { one: requestStatus(bodyOne.requestId), two: requestStatus(bodyTwo.requestId) };
      out.library = { one: libraryM4b(ASIN.one), two: libraryM4b(ASIN.two) };
      out.tempAtEnd = tempListing();
      out.downloadTmp = sh(`find /downloads -name '*.tmp' 2>/dev/null | head -20; true`).trim();
      out.sourceFiles = sh(`ls ${q(SRC)}`).trim().split('\n');
      out.events = fmtEvents(eventsSince(markOne)).split('\n').filter((l) => /merge|Merge|temp|tag|Tag|Organiz|error|Error/.test(l));
    });
  } finally {
    if (pid) release(pid);
    writeEvidence('629/result.json', { image: process.env.E2E_RMAB_IMAGE || '', run: RUN, ...out });
  }

  const whileHeld = String(out.tempWhileOneHeld);
  const afterTwo = String(out.tempAfterTwo);
  const lib = out.library as Record<'one' | 'two', ReturnType<typeof libraryM4b>>;
  const events = (out.events as string[]).join('\n');

  // Book 1's own folder and partial survive book 2's whole run
  const heldFolders = Object.keys(parseListing(whileHeld)).filter((name) => RUN_DIR.test(name));
  expect.soft(heldFolders, 'book 1 merges in a merge-* folder of its own').toHaveLength(1);
  const oneFolder = heldFolders[0] ?? '(none)';
  const onePartial = parseListing(whileHeld)[oneFolder]?.[`${TITLE}.m4b`];
  expect.soft(onePartial, "book 1's partial merged file is there while held").toBeGreaterThan(0);
  expect.soft(parseListing(afterTwo)[oneFolder]?.[`${TITLE}.m4b`], "book 1's folder and partial are untouched by book 2").toBe(onePartial);
  expect.soft(out.statusOneWhileHeld, 'book 1 still processing while held').toBe('processing');

  // Both imports end merged, full length, each with its own title and ASIN
  expect.soft(out.status, 'both requests downloaded').toEqual({ one: 'downloaded', two: 'downloaded' });
  for (const [key, asin] of [['one', ASIN.one], ['two', ASIN.two]] as const) {
    const m4b = lib[key];
    expect.soft(m4b, `book ${key}: a merged m4b in the library`).not.toBeNull();
    expect.soft(Math.abs((m4b?.duration ?? 0) - TOTAL_SECONDS), `book ${key}: full length`).toBeLessThan(1.5);
    expect.soft(m4b?.tags.title, `book ${key}: title tag`).toBe(TITLE);
    expect.soft(m4b?.tags.asin, `book ${key}: its own ASIN tag`).toBe(asin);
  }
  expect.soft(events, 'no merge failed').not.toMatch(/Chapter merge failed|Chapter merging error/);

  // Nothing left behind
  expect.soft(Object.keys(parseListing(String(out.tempAtEnd))).filter((name) => RUN_DIR.test(name)), 'no merge-* folder left').toEqual([]);
  expect.soft(out.downloadTmp, 'no tagged copy left under /downloads').toBe('');
  expect.soft(out.sourceFiles, 'the source folder is untouched').toEqual(['Chapter 01.mp3', 'Chapter 02.mp3', 'Chapter 03.mp3']);
});

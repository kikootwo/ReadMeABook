/**
 * Component: E2E regression #622 (an Opus-only folder lists and imports through Manual Import)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Run with `--offline-fixtures --overrides abs-fake-metadata` (fake ASIN seeded in the database, real
 * Audiobookshelf). Three Opus tracks are generated in the rmab container with ffmpeg lavfi tones
 * (libopus, else ffmpeg's native opus encoder). Merge and tagging are on so their skip paths run:
 * browse lists the 3 files; Manual Import is accepted; the organize log says the merge was skipped
 * (unsupported format) and tagging failed per file without failing the import; the 3 files land in the
 * library; Audiobookshelf scans the folder in as an item and after one RMAB library scan the request is
 * available. On main browse lists nothing and
 * the import is refused (400). Every value is recorded first (expect.soft + 622/opus-import.json).
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, waitFor, writeEvidence, Rmab } from '../../lib/harness';
import {
  seedBook, withSettings, libraryFolder, libraryFiles, manualImportApi, cleanup,
  markJobs, eventsSince, fmtEvents, psql, sqlStr, sh, asApp, q,
} from './434-helpers';
import { runJob } from './232-tag-helpers';
import { absItemFor } from './library-delete-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);

const ASIN = 'B0E2E622A1';
const STAGE = '/downloads/e2e-622';
const SRC = `${STAGE}/run-${Date.now().toString(36)}/Opus Book [${ASIN}]`;
const NAMES = ['01.opus', '02.opus', '03.opus'];

/** Generate the Opus tracks as the app user; returns the encoder that wrote them ('' if none could). */
function genOpus(): string {
  const lines = NAMES.map((name, i) => {
    const out = q(`${SRC}/${name}`);
    const tone = q(`sine=frequency=${330 + i * 50}:duration=${3 + i}`);
    return `ffmpeg -nostdin -loglevel error -f lavfi -i ${tone} -ac 1 -c:a libopus -b:a 32k -y ${out} 2>/dev/null && echo libopus || `
      + `{ ffmpeg -nostdin -loglevel error -f lavfi -i ${tone} -ac 2 -ar 48000 -c:a opus -strict -2 -b:a 64k -y ${out} && echo opus; }`;
  });
  asApp(`mkdir -p ${q(SRC)}\n${lines.join('\n')} > ${q(`${SRC}.enc`)}`);
  return sh(`sort -u ${q(`${SRC}.enc`)} | tr '\\n' ' '`).trim();
}

test.afterAll(() => {
  const errors = cleanup([ASIN]);
  try {
    sh(`rm -rf ${q(STAGE)}`);
  } catch (error) {
    errors.push(String(error));
  }
  writeEvidence('622/cleanup.json', { errors });
});

test('622: Manual Import lists and imports an Opus-only folder; merge and tagging skipped; request available', async () => {
  const obs: Record<string, any> = { image: process.env.E2E_RMAB_IMAGE || '', src: SRC };
  obs.encoder = genOpus();
  obs.generated = sh(`cd ${q(SRC)}\nfor f in *; do printf '%s\\t%s\\n' "$f" "$(ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "$f")"; done`)
    .split('\n').filter(Boolean);
  expect(obs.generated, `generated Opus files (${obs.encoder})`).toEqual(NAMES.map((n) => `${n}\topus`));

  const bookId = seedBook(ASIN, 'E2E Opus Book');
  const rmab = await Rmab.loginAdmin();

  const browse = await rmab.raw('GET', `/api/admin/filesystem/browse?path=${encodeURIComponent(SRC)}`);
  const browsed = await browse.json().catch(() => ({}));
  obs.browse = { status: browse.status, audioFiles: (browsed.audioFiles || []).map((f: any) => f.name) };

  const mark = markJobs();
  await withSettings({ chapter_merging_enabled: 'true', metadata_tagging_enabled: 'true', file_rename_enabled: 'false' }, async () => {
    const r = await manualImportApi(rmab, { audiobookId: bookId, folderPath: SRC, cleanupSource: false }, mark);
    obs.response = { status: r.status, body: r.body, organized: r.organized, organizeError: r.organizeError };
  });
  obs.events = fmtEvents(eventsSince(mark)).split('\n').filter((l) => /merge|Merge|tag|Tag|audio files|error|Error|Organiz/.test(l));
  obs.libraryFolder = libraryFolder(ASIN);
  obs.libraryFiles = libraryFiles(obs.libraryFolder);

  const requestId: string | undefined = obs.response.body?.requestId;
  const status = () => (requestId ? psql(`select status from requests where id = ${sqlStr(requestId)}`) : '');
  obs.statusAfterOrganize = status();
  if (requestId && obs.statusAfterOrganize === 'downloaded' && obs.libraryFolder) {
    // Audiobookshelf scans until it has the Opus folder as an item; then one RMAB library scan matches it
    obs.absItemId = await absItemFor(obs.libraryFolder).catch((e) => `error: ${String(e)}`);
    obs.libraryScanJob = await runJob(rmab, 'plex_library_scan').catch((e) => String(e));
    obs.statusFinal = await waitFor('request available', async () => (status() === 'available' ? 'available' : null), {
      timeoutMs: 120_000, intervalMs: 3_000,
    }).catch(() => status());
  } else {
    obs.statusFinal = obs.statusAfterOrganize;
  }
  writeEvidence('622/opus-import.json', obs);

  const log = obs.events.join('\n');
  expect.soft(obs.browse, 'browse lists the 3 Opus files').toEqual({ status: 200, audioFiles: NAMES });
  expect.soft(obs.response.status, 'manual import accepted').toBe(200);
  expect.soft(log, 'merge skipped: Opus is not a merge format').toContain('Unsupported format (.opus) - skipping merge');
  expect.soft(log, 'tagging skipped per file, import not failed').toContain('Failed to tag 3 file(s)');
  expect.soft(obs.libraryFiles, 'the 3 Opus files are in the library folder').toEqual(NAMES);
  expect.soft(String(obs.absItemId ?? ''), 'Audiobookshelf has the Opus folder as an item').toMatch(/^(?!error)./);
  expect.soft(obs.statusFinal, 'request available').toBe('available');
});

/**
 * Component: E2E request download file name for a title outside Latin-1
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Default flags, not `--offline-fixtures`.
 * Smoke scenario book (3 mp3 tracks) is requested, downloaded and organized. Its title is then set in
 * the database to one with a typographic apostrophe and a Cyrillic word (the fake catalog has no such
 * title). The download link from POST /api/requests/:id/download-token is opened in the browser the way
 * the app's Download button opens it (`window.location.href`): first the zip, then, with the book's
 * folder pointed at a copy of one track, the single file. Each download keeps the full title as its file
 * name, and the single file's bytes match the track. HEAD on the link gives the same headers, and after
 * three HEAD requests no process in the app container holds a file of that folder open.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, Rmab, urls, waitFor, writeEvidence, evidencePath } from '../../lib/harness';
import { asApp, psql, q, sh, sqlStr } from './242-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);

const TITLE = 'The Keeper’s Тайна';

/** Opens the link as the Download button does; returns the browser's file name, header and bytes. */
async function downloadInBrowser(page: Page, rmab: Rmab, requestId: string, file: string) {
  const { downloadUrl } = await rmab.post<{ downloadUrl: string }>(`/api/requests/${requestId}/download-token`);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.evaluate((url) => { window.location.href = url; }, downloadUrl),
  ]);
  const saved = evidencePath('653', file);
  await download.saveAs(saved);
  const bytes = fs.readFileSync(saved);
  const head = await page.context().request.head(`${urls.rmab()}${downloadUrl}`);
  return {
    downloadUrl,
    suggestedFilename: download.suggestedFilename(),
    head: { status: head.status(), headers: head.headers() },
    bytes: bytes.length,
    magic: bytes.subarray(0, 2).toString('latin1'),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Open file descriptors of every process in the app container that point into `dir`. */
const openFilesUnder = (dir: string) =>
  sh(`for p in /proc/[0-9]*; do ls -l "$p/fd" 2>/dev/null; done | grep -cF ${q(`${dir}/`)} || true`).trim();

test('653: a title with a typographic apostrophe and a Cyrillic word downloads under its full name', async ({ page }) => {
  await fakeArr.scenario('smoke');
  const book = (await fakeArr.books()).phm;
  const rmab = await Rmab.loginAdmin();
  const requestId = (await rmab.requestBook(book)).request.id;

  await waitFor('request downloaded/available', async () => (
    ['downloaded', 'available'].includes(psql(`select status from requests where id = '${requestId}'`)) ? true : null
  ), { timeoutMs: 300_000, intervalMs: 3_000 });

  const audiobookId = psql(`select audiobook_id from requests where id = '${requestId}'`);
  const dir = psql(`select file_path from audiobooks where id = '${audiobookId}'`);
  expect(dir, 'organized book folder').toMatch(/^\/media\//);
  psql(`update audiobooks set title = ${sqlStr(TITLE)} where id = '${audiobookId}'`);
  expect(psql(`select title from audiobooks where id = '${audiobookId}'`)).toBe(TITLE);

  await page.goto(`${urls.rmab()}/login`);

  // Several tracks: one zip
  const zip = await downloadInBrowser(page, rmab, requestId, 'download.zip');

  // One track: the file as it is
  const tracks = asApp(`cd ${q(dir)}\nls -1 | grep -i '\\.mp3$'`).trim().split('\n').filter(Boolean);
  expect(tracks.length, 'the smoke book is several mp3 files').toBeGreaterThanOrEqual(2);
  const singleDir = `${dir}-653-single`;
  asApp(`mkdir -p ${q(singleDir)}\ncp ${q(`${dir}/${tracks[0]}`)} ${q(singleDir)}/`);
  const trackSha = asApp(`sha256sum < ${q(`${singleDir}/${tracks[0]}`)} | cut -d' ' -f1`).trim();
  psql(`update audiobooks set file_path = ${sqlStr(singleDir)} where id = '${audiobookId}'`);
  const single = await downloadInBrowser(page, rmab, requestId, 'download.mp3');

  // HEAD answers with the headers and leaves no file open
  for (let i = 0; i < 3; i++) await page.context().request.head(`${urls.rmab()}${single.downloadUrl}`);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const openAfterHead = openFilesUnder(singleDir);

  writeEvidence('653/download-filename.json', { requestId, title: TITLE, dir, singleDir, zip, single, trackSha, openAfterHead });

  const encodedTitle = encodeURIComponent(TITLE);
  expect(zip.suggestedFilename).toBe(`${TITLE}.zip`);
  expect(zip.head.status).toBe(200);
  expect(zip.head.headers['content-type']).toBe('application/zip');
  expect(zip.head.headers['content-disposition']).toBe(`attachment; filename="The Keeper's.zip"; filename*=UTF-8''${encodedTitle}.zip`);
  expect(zip.magic).toBe('PK');
  expect(single.suggestedFilename).toBe(`${TITLE}.mp3`);
  expect(single.head.status).toBe(200);
  expect(single.head.headers['content-disposition']).toBe(`attachment; filename="The Keeper's.mp3"; filename*=UTF-8''${encodedTitle}.mp3`);
  expect(single.head.headers['content-length']).toBe(String(single.bytes));
  expect(single.sha256).toBe(trackSha);
  expect(openAfterHead).toBe('0');
});

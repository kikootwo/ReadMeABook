/**
 * Component: Request File Download (body streams)
 * Documentation: documentation/backend/services/auth.md
 *
 * The body of GET /api/requests/[id]/download as a Node stream: one file as it is, or several
 * files zipped as the client reads them. The caller pipes it to the response; destroying the
 * stream (a cancel) closes every file it opened.
 */

import { RMABLogger } from '@/lib/utils/logger';
import fs from 'fs';
import path from 'path';
import { ZipArchive } from 'archiver';
import { PassThrough, Readable } from 'stream';

const logger = RMABLogger.create('API.Download');

/**
 * Zips the files as the client reads the response. A cancel or a failure closes every file the
 * zip opened; a failure is logged once and ends the stream with an error.
 */
export function streamZip(requestId: string, filePaths: string[]): Readable {
  // Flat entry names: '/' or '\' becomes '_', so each file stays at the zip root; so does ':',
  // since archiver drops a leading 'word:' from entry names. Stat first, so a file that is gone
  // fails the request before the zip starts.
  const entries = filePaths.map(filePath => ({
    filePath,
    name: path.basename(filePath).replace(/[\\/:]/g, '_'),
    stats: fs.lstatSync(filePath),
  }));

  const output = new PassThrough();
  const archive = new ZipArchive({ zlib: { level: 6 } });
  let current: fs.ReadStream | null = null;
  let failed = false;
  const fail = (err: Error) => {
    if (failed) return;
    failed = true;
    logger.error('Zip download failed', { requestId, error: err.message });
    output.destroy(err);
  };
  archive.on('error', fail);
  // A file archiver can't add: fail rather than send a zip without it
  archive.on('warning', fail);
  // Done, cancelled or failed: stop the archive and close the file being read, if any
  output.once('close', () => {
    archive.abort();
    current?.destroy();
  });
  archive.pipe(output);

  // One entry at a time: archiver starts reading a stream as soon as it is appended, so the next
  // file is opened only when the previous entry is written, and only one file is open at a time
  let next = 0;
  const appendNext = () => {
    if (failed || output.destroyed) return;
    if (next === entries.length) {
      // Failures arrive on 'error'; the promise only repeats them
      archive.finalize().catch(() => {});
      return;
    }
    const { filePath, name, stats } = entries[next++];
    if (stats.isFile()) {
      current = fs.createReadStream(filePath);
      current.on('error', fail);
      archive.append(current, { name, stats });
    } else {
      // A directory or symlink: archiver writes the entry without opening a file
      current = null;
      archive.file(filePath, { name, stats });
    }
  };
  archive.on('entry', appendNext);
  appendNext();

  return output;
}

/**
 * Sends one file as the client reads the response, never past `size` (the Content-Length, from
 * the same stat; at least 1): a file that grew since then sends no extra byte. A cancel closes the
 * file. A read error after the open is logged and ends the stream with an error; a failed open is
 * not logged here, since the caller answers it with a 500 and logs it there.
 */
export function streamFile(requestId: string, filePath: string, size: number): Readable {
  const fileStream = fs.createReadStream(filePath, { start: 0, end: size - 1 });
  let opened = false;
  fileStream.once('open', () => {
    opened = true;
  });
  // A cancel destroys the stream without an error, so only a real read error is logged
  fileStream.on('error', err => {
    if (opened) logger.error('File stream error', { requestId, error: err.message });
  });
  return fileStream;
}

/**
 * Component: Request File Download Route Tests (single file: slow reader, cancel, read error;
 * no file opened before the headers are built, or for HEAD)
 * Documentation: documentation/backend/services/auth.md
 *
 * Runs the real route through Next's apiResolver over a real socket. The slow-reader test counts the
 * chunks a synchronous source makes; the other tests use a real temp file and count file handles and
 * bytes read by wrapping fs.open, fs.read and fs.close, which every fs.ReadStream calls. Sockets
 * buffer more than web streams, so the slow-reader bounds are "under 16 MiB of 64 MiB".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { createPrismaMock } from '../helpers/prisma';
import { servePagesApi } from '../helpers/pages-api';

const prismaMock = createPrismaMock();
const { logged } = vi.hoisted(() => ({
  logged: [] as Array<{ level: string; message: string; metadata?: Record<string, unknown> }>,
}));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

// Set `value` to make the route's Content-Disposition value one a header cannot carry
const { brokenDisposition } = vi.hoisted(() => ({ brokenDisposition: { value: null as string | null } }));
vi.mock('@/lib/utils/content-disposition', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils/content-disposition')>();
  return {
    ...actual,
    attachmentDisposition: (baseName: string, extension: string) =>
      brokenDisposition.value ?? actual.attachmentDisposition(baseName, extension),
  };
});

vi.mock('@/lib/utils/logger', () => {
  const make = () => ({
    debug: () => {},
    info: () => {},
    warn: (message: string, metadata?: Record<string, unknown>) => logged.push({ level: 'warn', message, metadata }),
    error: (message: string, metadata?: Record<string, unknown>) => logged.push({ level: 'error', message, metadata }),
  });
  return { RMABLogger: { create: make, forJob: make } };
});

type Callback = (...args: unknown[]) => void;
type FsFn = (...args: unknown[]) => unknown;
const mutableFs = fs as unknown as Record<'open' | 'read' | 'close', FsFn>;
const realFs = { open: mutableFs.open, read: mutableFs.read, close: mutableFs.close };
const realCreateReadStream = fs.createReadStream;

const KB = 1024;
const MB = 1024 * KB;
const openFds = new Set<number>();
let bytesRead = 0;
let failReadsAfter: number | null = null;

/** Tracks every file the route opens under `dir`; once `failReadsAfter` bytes are read, its reads fail with EIO */
function instrumentFs(dir: string) {
  mutableFs.open = function (this: unknown, file: unknown, ...rest: unknown[]) {
    const cb = rest[rest.length - 1];
    if (typeof file === 'string' && path.resolve(file).startsWith(dir) && typeof cb === 'function') {
      rest[rest.length - 1] = (err: unknown, fd: number) => {
        if (!err) openFds.add(fd);
        (cb as Callback)(err, fd);
      };
    }
    return realFs.open.call(fs, file, ...rest);
  };
  mutableFs.read = function (this: unknown, fd: unknown, ...rest: unknown[]) {
    const cb = rest[rest.length - 1];
    if (typeof fd === 'number' && openFds.has(fd) && typeof cb === 'function') {
      if (failReadsAfter !== null && bytesRead >= failReadsAfter) {
        const err = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' });
        process.nextTick(cb as Callback, err);
        return undefined;
      }
      rest[rest.length - 1] = (err: unknown, n: number, buf: unknown) => {
        if (!err) bytesRead += n;
        (cb as Callback)(err, n, buf);
      };
    }
    return realFs.read.call(fs, fd, ...rest);
  };
  mutableFs.close = function (this: unknown, fd: unknown, ...rest: unknown[]) {
    if (typeof fd === 'number') openFds.delete(fd);
    return realFs.close.call(fs, fd, ...rest);
  };
}

/** Records every read stream the route creates, so a test can check it was destroyed */
function recordStreams(): fs.ReadStream[] {
  const created: fs.ReadStream[] = [];
  vi.spyOn(fs, 'createReadStream').mockImplementation(((...args: Parameters<typeof fs.createReadStream>) => {
    const stream = realCreateReadStream.apply(fs, args);
    created.push(stream);
    return stream;
  }) as typeof fs.createReadStream);
  return created;
}

const api = servePagesApi('/api/requests/[id]/download', () => import('@/pages/api/requests/[id]/download'));

async function callRoute(method: 'GET' | 'HEAD'): Promise<Response> {
  const { generateDownloadToken } = await import('@/lib/utils/jwt');
  const token = generateDownloadToken('user-1', 'req-1');
  return api.callRoute(method, `/api/requests/req-1/download?token=${token}`);
}

async function startDownload(expectedLength: number): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const response = await callRoute('GET');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/octet-stream');
  expect(response.headers.get('content-disposition')).toBe('attachment; filename="My Book.m4b"');
  expect(response.headers.get('content-length')).toBe(String(expectedLength));
  return response.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await sleep(20);
  return condition();
}

/** Reads to the end; 'timeout' when the response neither ends nor fails within `ms` */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number) {
  const read = (async () => {
    try {
      for (;;) {
        if ((await reader.read()).done) return 'done' as const;
      }
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  })();
  return Promise.race([read, sleep(ms).then(() => 'timeout' as const)]);
}

describe('GET /api/requests/[id]/download (single file stream)', () => {
  let bookDir: string;
  let filePath: string;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null;
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    logged.length = 0;
    uncaught.length = 0;
    openFds.clear();
    bytesRead = 0;
    failReadsAfter = null;
    brokenDisposition.value = null;
    reader = null;
    bookDir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-download-file-stream-')));
    filePath = path.join(bookDir, 'book.m4b');
    prismaMock.request.findFirst.mockResolvedValue({
      id: 'req-1',
      userId: 'user-1',
      status: 'downloaded',
      type: 'audiobook',
      audiobook: { title: 'My Book', filePath: bookDir },
    });
    prismaMock.configuration.findUnique.mockResolvedValue(null);
    prismaMock.user.findUnique.mockResolvedValue({
      role: 'user',
      downloadAccess: null,
      deletedAt: null,
      registrationStatus: 'approved',
      sessionsInvalidatedAt: null,
    });
    process.on('uncaughtException', onUncaught);
    instrumentFs(bookDir);
  });

  afterEach(async () => {
    await reader?.cancel().catch(() => {});
    await sleep(50);
    Object.assign(mutableFs, realFs);
    vi.restoreAllMocks();
    process.off('uncaughtException', onUncaught);
    try {
      fs.rmSync(bookDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // a handle left open by a failing run keeps the folder on Windows
    }
  });

  it('makes no more of the file than the client takes while it is paused, then carries on', async () => {
    const chunkSize = 64 * KB;
    const chunkCount = 1024; // 64 MiB
    fs.writeFileSync(filePath, Buffer.alloc(chunkSize * chunkCount));
    // A source that makes each chunk the moment it is asked: with no backpressure, a flowing
    // stream drains all of it in one tick
    let made = 0;
    const source = new Readable({
      highWaterMark: chunkSize,
      read() {
        if (made === chunkCount) this.push(null);
        else this.push(Buffer.alloc(chunkSize, made++ % 256));
      },
    });
    vi.spyOn(fs, 'createReadStream').mockReturnValue(source as unknown as fs.ReadStream);

    reader = await startDownload(chunkSize * chunkCount);
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value!.byteLength).toBeGreaterThan(0); // socket reads do not keep the source's chunk size
    await sleep(500); // the client stops reading
    const madeWhilePaused = made;
    console.log(`[file-stream] made while the client paused: ${((madeWhilePaused * chunkSize) / MB).toFixed(1)} MiB of 64 MiB`);

    expect(madeWhilePaused * chunkSize).toBeLessThan(16 * MB);

    // The client reads on: every chunk arrives, in order
    const parts: Buffer[] = [Buffer.from(first.value!)];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
    }
    reader = null;
    const body = Buffer.concat(parts);
    const chunkMarks = Array.from({ length: chunkCount }, (_, i) => body[i * chunkSize]);
    expect({ length: body.length, made }).toEqual({ length: chunkSize * chunkCount, made: chunkCount });
    expect(chunkMarks).toEqual(Array.from({ length: chunkCount }, (_, i) => i % 256));
  });

  it('reads a real file only as fast as the client reads it', async () => {
    fs.writeFileSync(filePath, crypto.randomBytes(64 * MB));
    reader = await startDownload(64 * MB);

    await reader.read();
    await sleep(500); // the client stops reading
    const readWhilePaused = bytesRead;
    console.log(`[file-stream] read from disk while the client paused: ${(readWhilePaused / MB).toFixed(1)} MiB of 64 MiB`);

    expect(readWhilePaused).toBeLessThan(16 * MB);

    let received = 0;
    while (received < 2 * MB) received += (await reader.read()).value?.byteLength ?? 0;
    expect(bytesRead).toBeGreaterThan(readWhilePaused);
  });

  it('closes the file when the client cancels, without logging an error', async () => {
    fs.writeFileSync(filePath, crypto.randomBytes(4 * MB));
    const created = recordStreams();
    reader = await startDownload(4 * MB);

    await reader.read();
    expect(openFds.size).toBe(1);
    await reader.cancel();
    reader = null;

    await waitFor(() => openFds.size === 0, 3000);
    await sleep(100);
    expect(created).toHaveLength(1);
    expect({
      destroyed: created[0].destroyed,
      stillOpen: openFds.size,
      errors: logged.filter((entry) => entry.level === 'error'),
      uncaught: uncaught.map(String),
    }).toEqual({ destroyed: true, stillOpen: 0, errors: [], uncaught: [] });
  });

  it('ends the response with the read error, logs it once and closes the file', async () => {
    fs.writeFileSync(filePath, crypto.randomBytes(MB));
    // The first chunk goes out with the head; a read that fails before any byte is written ends the
    // connection before the head, so the client would see no response at all
    failReadsAfter = 64 * KB;
    reader = await startDownload(MB);

    const outcome = await drain(reader, 5000);
    reader = null;

    await waitFor(() => openFds.size === 0, 3000);
    expect(outcome).toBeInstanceOf(Error);
    // The server's error does not cross the socket: the client sees the connection cut short. The
    // EIO itself is checked in the log below
    expect((outcome as Error).message).toBe('terminated');
    expect({ stillOpen: openFds.size, uncaught: uncaught.map(String) }).toEqual({ stillOpen: 0, uncaught: [] });
    const errors = logged.filter((entry) => entry.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].metadata).toMatchObject({ requestId: 'req-1', error: expect.stringContaining('EIO') });
  });

  describe('files are opened only once the headers are built', () => {
    const cyrillicTitle = 'Мастер и Маргарита';
    const useTitle = (title: string) => prismaMock.request.findFirst.mockResolvedValue({
      id: 'req-1', userId: 'user-1', status: 'downloaded', type: 'audiobook',
      audiobook: { title, filePath: bookDir },
    });

    it.each([
      ['a single file', ['book.m4b']],
      ['a zip', ['01.mp3', '02.mp3']],
    ])('answers 500 and opens no file for %s when the header value is not valid', async (_label, names) => {
      for (const name of names) fs.writeFileSync(path.join(bookDir, name), crypto.randomBytes(64 * KB));
      useTitle(cyrillicTitle);
      brokenDisposition.value = `attachment; filename="${cyrillicTitle}.m4b"`;
      const created = recordStreams();

      const response = await callRoute('GET');

      await sleep(100);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'DownloadError', message: 'Failed to serve file' });
      expect({ streams: created.length, stillOpen: openFds.size }).toEqual({ streams: 0, stillOpen: 0 });
    });

    // The case above is refused by Headers inside prepareDownload; this one reaches the route's own
    // header check, which must run before any file is opened
    it.each([
      ['a single file', ['book.m4b']],
      ['a zip', ['01.mp3', '02.mp3']],
    ])('answers 500 and opens no file for %s when Node refuses a header that Headers accepted', async (_label, names) => {
      for (const name of names) fs.writeFileSync(path.join(bookDir, name), crypto.randomBytes(64 * KB));
      useTitle('My Book');
      vi.spyOn(http, 'validateHeaderValue').mockImplementation(() => {
        throw new TypeError('Invalid character in header content');
      });
      const created = recordStreams();

      const response = await callRoute('GET');

      await sleep(100);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'DownloadError', message: 'Failed to serve file' });
      expect({ streams: created.length, stillOpen: openFds.size }).toEqual({ streams: 0, stillOpen: 0 });
    });

    it.each([
      ['a single file', ['book.m4b'], 'application/octet-stream'],
      ['a zip', ['01.mp3', '02.mp3'], 'application/zip'],
    ])('answers HEAD for %s with the GET headers and opens no file', async (_label, names, contentType) => {
      for (const name of names) fs.writeFileSync(path.join(bookDir, name), crypto.randomBytes(64 * KB));
      useTitle('The Hitchhiker’s Guide');
      const created = recordStreams();

      const head = await callRoute('HEAD');

      await sleep(100);
      expect({ streams: created.length, stillOpen: openFds.size }).toEqual({ streams: 0, stillOpen: 0 });
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();

      const get = await callRoute('GET');
      reader = get.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      expect(head.headers.get('content-type')).toBe(contentType);
      // A zip GET is sent chunked; a HEAD sends no body, so no framing header
      const withoutConnection = (response: Response) =>
        [...response.headers.entries()].filter(([name]) => !['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(name));
      expect(withoutConnection(head)).toEqual(withoutConnection(get));
    });
  });
});

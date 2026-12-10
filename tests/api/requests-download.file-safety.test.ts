/**
 * Component: Request File Download Route Tests (client gone during the checks or while the file
 * opens, file size changed after the checks, empty file, file that cannot be opened)
 * Documentation: documentation/backend/services/auth.md
 *
 * Runs the real route through Next's apiResolver over a real socket, with a real temp file whose
 * handles and reads are counted (tests/helpers/download-files.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { createPrismaMock } from '../helpers/prisma';
import { servePagesApi, type ServedExchange } from '../helpers/pages-api';
import { files, recordStreams, trackFiles, untrackFiles } from '../helpers/download-files';

const prismaMock = createPrismaMock();
const { logged } = vi.hoisted(() => ({
  logged: [] as Array<{ level: string; message: string; metadata?: Record<string, unknown> }>,
}));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

vi.mock('@/lib/utils/logger', () => {
  const make = () => ({
    debug: () => {},
    info: () => {},
    warn: (message: string, metadata?: Record<string, unknown>) => logged.push({ level: 'warn', message, metadata }),
    error: (message: string, metadata?: Record<string, unknown>) => logged.push({ level: 'error', message, metadata }),
  });
  return { RMABLogger: { create: make, forJob: make } };
});

const KB = 1024;
const MB = 1024 * KB;
const api = servePagesApi('/api/requests/[id]/download', () => import('@/pages/api/requests/[id]/download'));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await sleep(20);
  return condition();
}

async function downloadUrl() {
  const { generateDownloadToken } = await import('@/lib/utils/jwt');
  return `/api/requests/req-1/download?token=${generateDownloadToken('user-1', 'req-1')}`;
}

/** Sends a GET on its own socket, which reads nothing; the caller closes it */
async function sendGet() {
  const { port } = new URL(await api.origin());
  const url = await downloadUrl();
  const socket = net.connect(Number(port), '127.0.0.1');
  socket.on('error', () => {});
  socket.on('connect', () => socket.write(`GET ${url} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
  return socket;
}

/** The server's side of the latest request */
const lastExchange = () => api.exchanges[api.exchanges.length - 1];
/** The route's own test for a client that left */
const serverSawClose = (exchange: ServedExchange) => exchange.req.destroyed || exchange.res.destroyed;

/** Sends the requests one after another on one keep-alive socket, reading each body by its Content-Length */
async function keepAlive(methods: Array<'GET' | 'HEAD'>) {
  const { port } = new URL(await api.origin());
  const url = await downloadUrl();
  const socket = net.connect(Number(port), '127.0.0.1');
  let buffered = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    wake?.();
  });
  const more = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no more bytes within 5 s (${responses.length} done, ${buffered.length} buffered: ${buffered.subarray(0, 300).toString('latin1')})`)), 5000);
    wake = () => {
      clearTimeout(timer);
      wake = null;
      resolve();
    };
  });
  await new Promise((resolve) => socket.once('connect', resolve));

  const responses: Array<{ statusLine: string; contentLength: number; body: Buffer }> = [];
  try {
    for (const method of methods) {
      socket.write(`${method} ${url} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      let headEnd: number;
      while ((headEnd = buffered.indexOf('\r\n\r\n')) < 0) await more();
      const [statusLine, ...lines] = buffered.subarray(0, headEnd).toString('latin1').split('\r\n');
      const contentLength = Number(lines.find((l) => /^content-length:/i.test(l))?.split(':')[1] ?? 0);
      const bodyLength = method === 'HEAD' ? 0 : contentLength;
      while (buffered.length < headEnd + 4 + bodyLength) await more();
      responses.push({ statusLine, contentLength, body: buffered.subarray(headEnd + 4, headEnd + 4 + bodyLength) });
      buffered = buffered.subarray(headEnd + 4 + bodyLength);
    }
    await sleep(100); // anything sent past the last response would arrive here
    return { responses, leftover: buffered.length };
  } finally {
    socket.destroy();
  }
}

describe('GET /api/requests/[id]/download (files kept safe)', () => {
  let bookDir: string;
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  const record = () => ({
    id: 'req-1', userId: 'user-1', status: 'downloaded', type: 'audiobook',
    audiobook: { title: 'My Book', filePath: bookDir },
  });
  const account = () => ({
    role: 'user', downloadAccess: null, deletedAt: null, registrationStatus: 'approved', sessionsInvalidatedAt: null,
  });
  const errors = () => logged.filter((entry) => entry.level === 'error');
  const write = (name: string, bytes: Buffer) => fs.writeFileSync(path.join(bookDir, name), bytes);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    logged.length = 0;
    uncaught.length = 0;
    bookDir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-download-file-safety-')));
    prismaMock.request.findFirst.mockResolvedValue(record());
    prismaMock.configuration.findUnique.mockResolvedValue(null);
    prismaMock.user.findUnique.mockResolvedValue(account());
    process.on('uncaughtException', onUncaught);
    trackFiles(bookDir);
  });

  afterEach(async () => {
    await sleep(50);
    untrackFiles();
    vi.restoreAllMocks();
    process.off('uncaughtException', onUncaught);
    try {
      fs.rmSync(bookDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // a handle left open by a failing run keeps the folder on Windows
    }
  });

  it.each([
    ['a single file', ['book.m4b']],
    ['a zip', ['01.mp3', '02.mp3']],
  ])('opens no file for %s when the client leaves during the checks, and logs no error', async (_label, names) => {
    for (const name of names) write(name, crypto.randomBytes(4 * MB));
    // The checks' first lookup waits for the test, so the client leaves while the route is
    // provably inside the checks, and the checks end only once the server has seen it go
    let inChecks = false;
    let endChecks!: () => void;
    const checksHeld = new Promise<void>((resolve) => {
      endChecks = resolve;
    });
    prismaMock.user.findUnique.mockImplementation(async () => {
      inChecks = true;
      await checksHeld;
      return account();
    });
    const created = recordStreams();
    const heads = vi.spyOn(http.ServerResponse.prototype, 'writeHead');
    const consoleSpies = (['warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

    const socket = await sendGet();
    expect(await waitFor(() => inChecks, 3000)).toBe(true);
    const exchange = lastExchange();
    socket.destroy();
    const closeSeen = await waitFor(() => serverSawClose(exchange), 3000);
    endChecks();
    await exchange.done;

    const consoleLines = consoleSpies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(' ')));
    expect({
      closeSeen,
      streams: created.length,
      fileHeads: heads.mock.calls.filter(([, headers]) => headers !== undefined).length,
      stillOpen: files.openFds.size,
      errors: errors(),
      uncaught: uncaught.map(String),
      // Next warns, outside production, about a handler that sent nothing, with the URL and its token
      consoleWithToken: consoleLines.filter((line) => line.includes('token=')),
    }).toEqual({ closeSeen: true, streams: 0, fileHeads: 0, stillOpen: 0, errors: [], uncaught: [], consoleWithToken: [] });
  });

  it('writes no head and closes the file when the client leaves while the file opens, and logs nothing with the token', async () => {
    write('book.m4b', crypto.randomBytes(4 * MB));
    const created = recordStreams();
    const heads = vi.spyOn(http.ServerResponse.prototype, 'writeHead');
    const consoleSpies = (['warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    let socket: net.Socket | null = null;
    let openStarted = false;
    let goneSeenBeforeOpen = false;
    // The client leaves once the open has started, and the open completes only after the route saw
    // it go (its close listener destroys the stream), so the route meets a gone client after the open
    files.beforeOpen = () => {
      openStarted = true;
      socket?.destroy();
      return waitFor(() => created[0]?.destroyed === true, 3000).then((gone) => {
        goneSeenBeforeOpen = gone;
      });
    };

    socket = await sendGet();
    expect(await waitFor(() => openStarted, 3000)).toBe(true);
    await waitFor(() => goneSeenBeforeOpen && files.openFds.size === 0, 3000);
    // The route and Next's check of a handler that sent nothing have both finished
    await lastExchange().done;

    const consoleLines = consoleSpies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(' ')));
    expect({
      goneSeenBeforeOpen,
      // The file's head carries its headers; end() on a response with no head calls writeHead with
      // the status alone, which sends nothing on a destroyed response
      fileHeads: heads.mock.calls.filter(([, headers]) => headers !== undefined).length,
      streams: created.length,
      notDestroyed: created.filter((stream) => !stream.destroyed).length,
      stillOpen: files.openFds.size,
      errors: errors(),
      uncaught: uncaught.map(String),
      consoleWithToken: consoleLines.filter((line) => line.includes('token=')),
    }).toEqual({
      goneSeenBeforeOpen: true, fileHeads: 0, streams: 1, notDestroyed: 0, stillOpen: 0, errors: [], uncaught: [], consoleWithToken: [],
    });
  });

  it('sends exactly Content-Length bytes of a file that grew after the checks, and the connection carries the next answer', async () => {
    const original = crypto.randomBytes(MB);
    write('book.m4b', original);
    files.beforeOpen = () => fs.appendFileSync(path.join(bookDir, 'book.m4b'), Buffer.alloc(64 * KB, 'a'));

    const { responses, leftover } = await keepAlive(['GET', 'HEAD']);

    expect(responses.map((r) => r.statusLine)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK']);
    expect(responses[0].contentLength).toBe(MB);
    expect(responses[0].body.equals(original)).toBe(true);
    expect({ leftover, errors: errors(), uncaught: uncaught.map(String) }).toEqual({ leftover: 0, errors: [], uncaught: [] });
  });

  it('cuts the connection on a file that shrank after the checks, logs it once and closes the file', async () => {
    write('book.m4b', crypto.randomBytes(MB));
    files.beforeOpen = () => fs.truncateSync(path.join(bookDir, 'book.m4b'), 512 * KB);

    const response = await api.callRoute('GET', await downloadUrl());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(MB));
    const reader = response.body!.getReader();
    const outcome = await Promise.race([
      (async () => {
        try {
          while (!(await reader.read()).done);
          return 'ended as complete';
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      })(),
      sleep(3000).then(() => 'still waiting after 3 s'),
    ]);
    await reader.cancel().catch(() => {});
    await waitFor(() => files.openFds.size === 0, 3000);

    // The client sees a broken transfer, not a short file taken as whole, and the process lives on
    expect(outcome).toBe('terminated');
    expect({ stillOpen: files.openFds.size, uncaught: uncaught.map(String) }).toEqual({ stillOpen: 0, uncaught: [] });
    expect(errors()).toEqual([
      { level: 'error', message: 'File ended before its announced size', metadata: { requestId: 'req-1', sent: 512 * KB, size: MB } },
    ]);
  });

  it('answers an empty file with its head and opens nothing', async () => {
    write('book.m4b', Buffer.alloc(0));
    const created = recordStreams();

    const response = await api.callRoute('GET', await downloadUrl());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('0');
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect({ streams: created.length, stillOpen: files.openFds.size, errors: errors() }).toEqual({ streams: 0, stillOpen: 0, errors: [] });
  });

  it('answers 500 Failed to serve file, logged once, for a file that cannot be opened', async () => {
    write('book.m4b', crypto.randomBytes(64 * KB));
    files.failOpen = Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES', errno: -13, syscall: 'open' });

    const response = await api.callRoute('GET', await downloadUrl());

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ error: 'DownloadError', message: 'Failed to serve file' });
    expect(errors()).toEqual([
      { level: 'error', message: 'Download failed', metadata: { error: 'EACCES: permission denied, open' } },
    ]);
    expect({ stillOpen: files.openFds.size, uncaught: uncaught.map(String) }).toEqual({ stillOpen: 0, uncaught: [] });
  });
});

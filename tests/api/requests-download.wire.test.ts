/**
 * Component: Request File Download Route Tests (on the wire)
 * Documentation: documentation/backend/services/auth.md
 *
 * Runs the Pages API route through Next's real apiResolver and reads the bytes on the socket:
 * Content-Length and framing, HEAD, the exact Content-Disposition bytes, the answer to every other
 * method, the query rules, the refusal bodies, and the config that keeps the token out of Next's
 * response size warning.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createPrismaMock } from '../helpers/prisma';
import { rawHeader, servePagesApi, type RawResponse } from '../helpers/pages-api';
import { generateDownloadToken } from '@/lib/utils/jwt';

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

const PAGE = '/api/requests/[id]/download';
const loadRoute = () => import('@/pages/api/requests/[id]/download');
const api = servePagesApi(PAGE, loadRoute);
// The control for case 8: the same handler with Next's default response limit
const apiWithLimit = servePagesApi(PAGE, async () => ({ ...(await loadRoute()), config: { api: { bodyParser: false } } }));

const MB = 1024 * 1024;
const TITLE = 'The Keeper’s Тайна';
const BIG = crypto.randomBytes(5 * MB);
const BIG_SHA = crypto.createHash('sha256').update(BIG).digest('hex');

let singleDir: string;
let zipDir: string;
let bigDir: string;

const linkFor = (requestId = 'req-1', userId = 'user-1') => generateDownloadToken(userId, requestId);
const urlFor = (token: string, requestId = 'req-1') => `/api/requests/${requestId}/download?token=${token}`;

function givenRequest(filePath: string | null, overrides: Record<string, unknown> = {}) {
  prismaMock.request.findFirst.mockResolvedValue({
    id: 'req-1', userId: 'user-1', status: 'downloaded', type: 'audiobook',
    audiobook: { title: TITLE, filePath }, ...overrides,
  });
}

/** Header lines less the ones that differ between two answers by connection or framing only */
const withoutFraming = (response: RawResponse) =>
  response.headers.filter(([name]) => !['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(name.toLowerCase()));

describe('GET /api/requests/[id]/download (on the wire)', () => {
  beforeAll(() => {
    const make = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    singleDir = make('rmab-download-wire-single-');
    fs.writeFileSync(path.join(singleDir, 'book.mp3'), crypto.randomBytes(64 * 1024));
    zipDir = make('rmab-download-wire-zip-');
    fs.writeFileSync(path.join(zipDir, '01.mp3'), crypto.randomBytes(64 * 1024));
    fs.writeFileSync(path.join(zipDir, '02.mp3'), crypto.randomBytes(64 * 1024));
    bigDir = make('rmab-download-wire-big-');
    fs.writeFileSync(path.join(bigDir, 'book.m4b'), BIG);
  });

  afterAll(() => {
    for (const dir of [singleDir, zipDir, bigDir]) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    logged.length = 0;
    givenRequest(singleDir);
    prismaMock.configuration.findUnique.mockResolvedValue(null);
    prismaMock.user.findUnique.mockResolvedValue({
      role: 'user', downloadAccess: null, deletedAt: null, registrationStatus: 'approved', sessionsInvalidatedAt: null,
    });
  });

  // Compression lives in Next's router server, not in apiResolver: the e2e download-wire spec (W1)
  // checks a gzip client against the real server
  it('writes Content-Length equal to the file size, with no Transfer-Encoding or Content-Encoding', async () => {
    givenRequest(bigDir);

    const response = await api.rawRequest('GET', urlFor(linkFor()));

    expect(response.status).toBe(200);
    expect(rawHeader(response, 'content-length')).toBe(String(BIG.length));
    expect(rawHeader(response, 'transfer-encoding')).toBeUndefined();
    expect(rawHeader(response, 'content-encoding')).toBeUndefined();
    expect(response.rawBody.length).toBe(BIG.length);
    expect(crypto.createHash('sha256').update(response.rawBody).digest('hex')).toBe(BIG_SHA);
  });

  it.each([
    ['a single file', () => singleDir, 'application/octet-stream'],
    ['a zip', () => zipDir, 'application/zip'],
  ])('answers HEAD with the GET headers and an empty body for %s', async (_label, dirOf, contentType) => {
    givenRequest(dirOf());
    const streamSpy = vi.spyOn(fs, 'createReadStream');

    const head = await api.rawRequest('HEAD', urlFor(linkFor()));
    expect(streamSpy).not.toHaveBeenCalled();
    const get = await api.rawRequest('GET', urlFor(linkFor()));

    expect(head.status).toBe(200);
    expect(head.rawBody.length).toBe(0);
    expect(rawHeader(head, 'content-type')).toBe(contentType);
    expect(withoutFraming(head)).toEqual(withoutFraming(get));
  });

  it.each([
    ['a single file', () => singleDir, '.mp3'],
    ['a zip', () => zipDir, '.zip'],
  ])('writes the Content-Disposition bytes for The Keeper’s Тайна on %s', async (_label, dirOf, ext) => {
    givenRequest(dirOf());

    const response = await api.rawRequest('GET', urlFor(linkFor()));

    const line = response.head.split('\r\n').find((l) => l.toLowerCase().startsWith('content-disposition:'));
    const expected =
      `content-disposition: attachment; filename="The Keeper's${ext}"; ` +
      `filename*=UTF-8''The%20Keeper%E2%80%99s%20%D0%A2%D0%B0%D0%B9%D0%BD%D0%B0${ext}`;
    expect(Buffer.from(line ?? '', 'latin1').equals(Buffer.from(expected, 'ascii'))).toBe(true);
    expect(line).toBe(expected);
  });

  it.each([
    ['OPTIONS', 204, 'GET, HEAD, OPTIONS'],
    ['POST', 405, undefined],
    ['PUT', 405, undefined],
    ['DELETE', 405, undefined],
    ['PATCH', 405, undefined],
    ['TRACE', 400, undefined],
    ['PROPFIND', 400, undefined],
  ])('answers the method table as today: %s', async (method, status, allow) => {
    const existsSpy = vi.spyOn(fs, 'existsSync');
    const streamSpy = vi.spyOn(fs, 'createReadStream');

    const response = await api.rawRequest(method, urlFor(linkFor()));

    expect(response.status).toBe(status);
    expect(rawHeader(response, 'allow')).toBe(allow);
    expect(response.body.length).toBe(0);
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    expect(existsSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
  });

  describe('query', () => {
    it('uses the first token when the query repeats it', async () => {
      const good = linkFor();

      const first = await api.callRoute('GET', `/api/requests/req-1/download?token=${good}&token=not-a-token`);
      const second = await api.callRoute('GET', `/api/requests/req-1/download?token=not-a-token&token=${good}`);

      expect(first.status).toBe(200);
      await first.arrayBuffer();
      expect(second.status).toBe(401);
      expect(await second.json()).toEqual({ error: 'Unauthorized', message: 'Invalid or expired download token' });
    });

    // The path id over an id query value is Next's merge, copied by the test helper; the e2e
    // download-wire spec (W6) checks it against real Next. Here: the route reads req.query.id
    it('reads the request id from req.query.id, and the token is refused for any other id', async () => {
      const served = await api.callRoute('GET', `/api/requests/req-1/download?token=${linkFor('req-1')}&id=req-2`);
      expect(served.status).toBe(200);
      await served.arrayBuffer();
      expect(prismaMock.request.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'req-1', deletedAt: null } }));

      const refused = await api.callRoute('GET', `/api/requests/req-2/download?token=${linkFor('req-1')}&id=req-1`);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'Unauthorized', message: 'Token does not match request' });
    });

    it('answers an empty token with 401 Missing download token', async () => {
      const response = await api.callRoute('GET', '/api/requests/req-1/download?token=');

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized', message: 'Missing download token' });
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    });
  });

  const refusals: Array<[string, () => string, () => void, number, string, string]> = [
    ['no token', () => '/api/requests/req-1/download', () => {}, 401, 'Unauthorized', 'Missing download token'],
    ['a token that does not verify', () => urlFor('not-a-token'), () => {}, 401, 'Unauthorized', 'Invalid or expired download token'],
    ['a token for another request', () => urlFor(linkFor('req-2')), () => {}, 401, 'Unauthorized', 'Token does not match request'],
    ['a missing account', () => urlFor(linkFor()), () => prismaMock.user.findUnique.mockResolvedValue(null),
      401, 'Unauthorized', 'Invalid or expired download token'],
    ['a deleted account', () => urlFor(linkFor()), () => prismaMock.user.findUnique.mockResolvedValue({
      role: 'user', downloadAccess: null, deletedAt: new Date(), registrationStatus: 'approved', sessionsInvalidatedAt: null,
    }), 401, 'Unauthorized', 'Invalid or expired download token'],
    ['an account without download access', () => urlFor(linkFor()), () => prismaMock.user.findUnique.mockResolvedValue({
      role: 'user', downloadAccess: false, deletedAt: null, registrationStatus: 'approved', sessionsInvalidatedAt: null,
    }), 403, 'Forbidden', 'You do not have download access'],
    ['a missing request', () => urlFor(linkFor()), () => prismaMock.request.findFirst.mockResolvedValue(null),
      404, 'NotFound', 'Request not found'],
    ['a request that is not completed', () => urlFor(linkFor()), () => givenRequest(singleDir, { status: 'downloading' }),
      400, 'BadRequest', 'Request is not yet completed'],
    ['a request with no file path', () => urlFor(linkFor()), () => givenRequest(null),
      404, 'NotFound', 'No file path available for this request'],
    ['a folder that is gone', () => urlFor(linkFor()), () => givenRequest(path.join(os.tmpdir(), 'rmab-download-wire-gone')),
      404, 'NotFound', 'File directory not found on disk'],
    ['a folder with no file of the request type', () => urlFor(linkFor()), () => givenRequest(singleDir, { type: 'ebook' }),
      404, 'NotFound', 'No matching files found in directory'],
  ];

  it.each(refusals)("writes each refusal with today's JSON body and content-type application/json: %s", async (_label, url, arrange, status, error, message) => {
    arrange();

    const response = await api.callRoute('GET', url());

    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ error, message });
  });

  it('exports config.api equal to { bodyParser: false, responseLimit: false }', async () => {
    const { config } = await loadRoute();

    expect(config.api).toStrictEqual({ bodyParser: false, responseLimit: false });
  });

  describe("Next's response size warning", () => {
    async function downloadBig(server: typeof api) {
      givenRequest(bigDir);
      const token = linkFor();
      const spies = (['warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      const response = await server.rawRequest('GET', urlFor(token));
      const output = spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(' ')));
      for (const spy of spies) spy.mockRestore();
      return { response, output, token };
    }

    it('logs neither the request URL nor the token for a download over 4 MB', async () => {
      const { response, output, token } = await downloadBig(api);

      expect(response.status).toBe(200);
      expect(response.rawBody.length).toBe(BIG.length);
      expect(output.filter((line) => line.includes('token=') || line.includes(token))).toEqual([]);
      expect(logged.filter((entry) => JSON.stringify(entry).includes(token))).toEqual([]);
    });

    it('control: with Next default response limit, the same download logs "exceeds 4MB" with the token', async () => {
      const { response, output, token } = await downloadBig(apiWithLimit);

      expect(response.status).toBe(200);
      // Next writes "API response for <req.url> exceeds 4MB. API Routes are meant to respond quickly..."
      const leaks = output.filter((line) => /exceeds 4 ?MB/.test(line) && line.includes(`token=${token}`));
      expect(leaks).toHaveLength(1);
    });
  });

  it('answers 500 Failed to serve file and opens no file when the database read throws', async () => {
    prismaMock.user.findUnique.mockRejectedValue(new Error('database is down'));
    const existsSpy = vi.spyOn(fs, 'existsSync');
    const streamSpy = vi.spyOn(fs, 'createReadStream');

    const response = await api.callRoute('GET', urlFor(linkFor()));

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ error: 'DownloadError', message: 'Failed to serve file' });
    expect(existsSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
    expect(logged.filter((entry) => entry.level === 'error').map((entry) => entry.message)).toEqual(['Download failed']);
  });
});

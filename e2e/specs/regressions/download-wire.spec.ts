/**
 * Component: E2E request download on the wire (size, HEAD, Range, methods, log, refusals, 404s)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Default flags, not `--offline-fixtures`. Needs the exec bridge.
 * Smoke scenario book is requested, downloaded and organized. A 40 MiB random file is written in the
 * app container to `<book folder>-wire-single/big.mp3` and the book's folder is pointed at it, so the
 * download link serves that one file. Raw HTTP/1.1 over node:net (fetch hides the framing), from the
 * runner to the app:
 * - W1 GET with Accept-Encoding gzip/deflate/br: 200, content-length = size = bytes received, same
 *   sha256, no transfer-encoding or content-encoding. A browser needs that length to show progress.
 * - W2 HEAD: content-length = size, the W1 header map (less date and keep-alive), no body.
 * - W3 Range bytes=0-99: 200 and the full file, no accept-ranges or content-range. Resume does not
 *   exist; this only pins today's answer.
 * - W4 OPTIONS, POST, TRACE, PROPFIND with the token: 204 + allow / 405 / 500 (Next refuses TRACE before the route) / 400; only the 500 has a body.
 * - W5 the app log after W1 holds neither the download token nor Next's "exceeds 4 MB" warning.
 * - W6 no token, a garbage token, the token on another request id: 401 JSON with today's bodies.
 * - W7 an unknown page and an unknown API path: 404 HTML.
 * Every header assertion is soft, so a failing image reports each difference. Evidence:
 * download-wire/headers.json (raw head of every case) and download-wire/timing.json. The token is
 * never written to evidence or to an assertion message.
 */

import { test, expect } from '@playwright/test';
import { execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, Rmab, urls, waitFor, writeEvidence, stackLogsSync } from '../../lib/harness';
import { asApp, psql, q, sqlStr } from './242-helpers';
import { rawRequest, header, headerMap, type RawResponse } from './download-wire-helpers';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.setTimeout(15 * 60_000);

const SIZE = 41_943_040; // 40 MiB, well over Next's 4 MB API response warning
const GZIP_ACCEPT = { 'Accept-Encoding': 'gzip, deflate, br' };
const OTHER_REQUEST_ID = '00000000-0000-4000-8000-000000000000';

const heads: Record<string, { status: number; head: string; bodyBytes: number }> = {};
const timing: Record<string, unknown> = {};

function record(name: string, res: RawResponse, redact: string) {
  heads[name] = { status: res.status, head: res.head.split(redact).join('<token>'), bodyBytes: res.body.length };
  timing[name] = { firstByteAt: res.firstByteAt, headAt: res.headAt, lastByteAt: res.lastByteAt, dataEvents: res.dataEvents, wireBodyBytes: res.wireBodyBytes };
}

test('download-wire: the download link answers on the wire as main does, with the file size', async () => {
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

  // One big file, so the link serves it as it is (one file: no zip)
  const singleDir = `${dir}-wire-single`;
  const bigFile = `${singleDir}/big.mp3`;
  asApp(`mkdir -p ${q(singleDir)}\nhead -c ${SIZE} /dev/urandom > ${q(bigFile)}`);
  const fileSha = asApp(`sha256sum < ${q(bigFile)} | cut -d' ' -f1`).trim();
  expect(asApp(`stat -c %s ${q(bigFile)}`).trim(), 'big file size on disk').toBe(String(SIZE));
  psql(`update audiobooks set file_path = ${sqlStr(singleDir)} where id = '${audiobookId}'`);

  const { downloadUrl } = await rmab.post<{ downloadUrl: string }>(`/api/requests/${requestId}/download-token`);
  const token = new URL(downloadUrl, urls.rmab()).searchParams.get('token') ?? '';
  expect(token.split('.').length, 'download token is a JWT').toBe(3);
  const base = urls.rmab();

  try {
    await runCases(base, requestId, downloadUrl, token, fileSha);
  } finally {
    writeEvidence('download-wire/headers.json', heads);
    writeEvidence('download-wire/timing.json', { requestId, singleDir, size: SIZE, fileSha, cases: timing });
  }
});

async function runCases(base: string, requestId: string, downloadUrl: string, token: string, fileSha: string) {
  const tokenTail = token.split('.')[2];

  // W1: size and progress
  const w1 = await rawRequest(base, 'GET', downloadUrl, GZIP_ACCEPT);
  record('W1-get', w1, token);
  expect.soft(w1.status, 'W1 status').toBe(200);
  expect.soft(header(w1, 'content-type'), 'W1 content-type').toBe('application/octet-stream');
  expect.soft(header(w1, 'content-length'), 'W1 content-length').toBe(String(SIZE));
  expect.soft(header(w1, 'transfer-encoding'), 'W1 transfer-encoding').toBeUndefined();
  expect.soft(header(w1, 'content-encoding'), 'W1 content-encoding').toBeUndefined();
  expect.soft(header(w1, 'content-disposition'), 'W1 content-disposition').toMatch(/^attachment; filename="/);
  expect.soft(w1.body.length, 'W1 bytes received').toBe(SIZE);
  expect.soft(w1.sha256, 'W1 sha256').toBe(fileSha);
  expect.soft(w1.headAt, 'W1 head (with the length) before the last body byte').toBeLessThanOrEqual(w1.lastByteAt);

  // W2: HEAD
  const w2 = await rawRequest(base, 'HEAD', downloadUrl, GZIP_ACCEPT);
  record('W2-head', w2, token);
  expect.soft(w2.status, 'W2 status').toBe(200);
  expect.soft(header(w2, 'content-length'), 'W2 content-length').toBe(String(SIZE));
  expect.soft(headerMap(w2), 'W2 header map equals W1').toEqual(headerMap(w1));
  expect.soft(w2.wireBodyBytes, 'W2 body bytes').toBe(0);

  // W3: Range is not supported; the answer is the full file
  const w3 = await rawRequest(base, 'GET', downloadUrl, { ...GZIP_ACCEPT, Range: 'bytes=0-99' });
  record('W3-range', w3, token);
  expect.soft(w3.status, 'W3 status').toBe(200);
  expect.soft(header(w3, 'content-length'), 'W3 content-length').toBe(String(SIZE));
  expect.soft(header(w3, 'accept-ranges'), 'W3 accept-ranges').toBeUndefined();
  expect.soft(header(w3, 'content-range'), 'W3 content-range').toBeUndefined();
  expect.soft(w3.body.length, 'W3 bytes received').toBe(SIZE);
  expect.soft(w3.sha256, 'W3 sha256').toBe(fileSha);

  // W4: methods other than GET and HEAD run no check. All but TRACE send no body. On main, TRACE
  // never reaches the route: Next builds a fetch Request, which refuses TRACE ("'TRACE' HTTP method
  // is unsupported"), so the answer is Next's plain-text 500 "Internal Server Error" (21 bytes).
  const methods: [string, number, string | undefined, number][] = [
    ['OPTIONS', 204, 'GET, HEAD, OPTIONS', 0],
    ['POST', 405, undefined, 0],
    ['TRACE', 500, undefined, 'Internal Server Error'.length],
    ['PROPFIND', 400, undefined, 0],
  ];
  for (const [method, status, allow, bodyBytes] of methods) {
    const res = await rawRequest(base, method, downloadUrl);
    record(`W4-${method}`, res, token);
    expect.soft(res.status, `W4 ${method} status`).toBe(status);
    expect.soft(header(res, 'allow'), `W4 ${method} allow`).toBe(allow);
    expect.soft(res.body.length, `W4 ${method} body bytes`).toBe(bodyBytes);
  }

  // W5: the log after a 40 MiB download holds neither the token nor Next's size warning
  const log = stackLogsSync('rmab').split(/\r?\n/);
  const tokenLines = log.filter((l) => l.includes(tokenTail) || l.includes('/download?token='));
  const sizeWarnings = log.filter((l) => l.includes('exceeds 4 MB'));
  const anyTokenParam = log.filter((l) => l.includes('token='));
  // Lines with any token= are kept as evidence with every value cut out
  const redactLine = (l: string) => l.split(tokenTail).join('<token-tail>').replace(/token=[^&\s"'\\]*/g, 'token=<redacted>').slice(0, 300);
  timing.W5 = { logLines: log.length, tokenLines: tokenLines.length, sizeWarnings: sizeWarnings.length, anyTokenParam: anyTokenParam.map(redactLine) };
  expect.soft(tokenLines.length, 'W5 log lines holding the download token').toBe(0);
  expect.soft(sizeWarnings.length, 'W5 log lines with "exceeds 4 MB"').toBe(0);

  // W6: refusals keep today's status, body and content-type
  const refusals: [string, string, string][] = [
    ['no-token', `/api/requests/${requestId}/download`, 'Missing download token'],
    ['garbage-token', `/api/requests/${requestId}/download?token=not-a-jwt`, 'Invalid or expired download token'],
    ['other-request', `/api/requests/${OTHER_REQUEST_ID}/download?token=${encodeURIComponent(token)}`, 'Token does not match request'],
  ];
  for (const [name, path, message] of refusals) {
    const res = await rawRequest(base, 'GET', path);
    record(`W6-${name}`, res, token);
    expect.soft(res.status, `W6 ${name} status`).toBe(401);
    expect.soft(header(res, 'content-type'), `W6 ${name} content-type`).toBe('application/json');
    expect.soft(res.body.toString('utf8'), `W6 ${name} body`).toBe(JSON.stringify({ error: 'Unauthorized', message }));
  }

  // W7: 404s keep their status and type next to a Pages API route
  for (const [name, path] of [['page', '/no-such-page'], ['api', '/api/no-such-route']]) {
    const res = await rawRequest(base, 'GET', path);
    record(`W7-${name}`, res, token);
    expect.soft(res.status, `W7 ${name} status`).toBe(404);
    expect.soft(header(res, 'content-type') ?? '', `W7 ${name} content-type`).toMatch(/^text\/html/);
  }
}

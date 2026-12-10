/**
 * Component: E2E request download on the wire (size, HEAD, Range, methods, log, refusals, 404s)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Default flags, not `--offline-fixtures`. Needs the exec bridge.
 * Smoke scenario book is requested, downloaded and organized. A 40 MiB random file is written in the
 * app container to `<book folder>-wire-single/big.mp3` and the book's folder is pointed at it, so the
 * download link serves that one file; later two small files in `<book folder>-wire-zip` make it a
 * zip. The book's folder is restored and both folders removed at the end, pass or fail. Raw HTTP/1.1
 * over node:net (fetch hides the framing), from the runner to the app:
 * - W1 GET with Accept-Encoding gzip/deflate/br: 200, content-length = size = bytes received, same
 *   sha256, no transfer-encoding or content-encoding. A browser needs that length to show progress.
 * - W2 HEAD: content-length = size, the W1 header map (less date and keep-alive), no body.
 * - W3 Range bytes=0-99: 200 and the full file, no accept-ranges or content-range. Resume does not
 *   exist; this only pins today's answer.
 * - W4 OPTIONS, POST, TRACE, PROPFIND with the token: 204 + allow / 405 / 400 / 400, no body.
 * - W5 the app log after W1 holds neither the download token nor Next's "exceeds 4MB" size warning.
 * - W6 no token, a garbage token, the token on another request id: 401 JSON with today's bodies.
 *   W6-id: a second id in the query (?id=<other>&token=...) on the right path: 200, the path id wins.
 * - W7 an unknown page and an unknown API path: 404 HTML.
 * - W8 the trailing-slash form .../download/?token=...: Next's redirect, not followed (status and
 *   location, token cut out).
 * - Z1 zip GET: 200, application/zip, chunked, no content-length, a zip body. Z2 zip HEAD: the Z1
 *   header map less framing, no content-length, no body.
 * A file whose size changes between the checks and the read (the read is bounded by the announced
 * length; a short file cuts the connection) is not checked here: it needs a hook inside the app
 * container between two steps of one request. The unit tests cover it
 * (tests/api/requests-download.file-safety.test.ts).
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
  const zipDir = `${dir}-wire-zip`;
  const bigFile = `${singleDir}/big.mp3`;
  const setFolder = (folder: string) => psql(`update audiobooks set file_path = ${sqlStr(folder)} where id = '${audiobookId}'`);
  let fileSha = '';

  try {
    asApp(`mkdir -p ${q(singleDir)}\nhead -c ${SIZE} /dev/urandom > ${q(bigFile)}`);
    fileSha = asApp(`sha256sum < ${q(bigFile)} | cut -d' ' -f1`).trim();
    expect(asApp(`stat -c %s ${q(bigFile)}`).trim(), 'big file size on disk').toBe(String(SIZE));
    setFolder(singleDir);

    const { downloadUrl } = await rmab.post<{ downloadUrl: string }>(`/api/requests/${requestId}/download-token`);
    const token = new URL(downloadUrl, urls.rmab()).searchParams.get('token') ?? '';
    expect(token.split('.').length, 'download token is a JWT').toBe(3);
    const base = urls.rmab();

    await runCases(base, requestId, downloadUrl, token, fileSha);

    // Two files: the link serves a zip
    asApp(`mkdir -p ${q(zipDir)}\nhead -c 1048576 /dev/urandom > ${q(`${zipDir}/01.mp3`)}\nhead -c 1048576 /dev/urandom > ${q(`${zipDir}/02.mp3`)}`);
    setFolder(zipDir);
    await runZipCases(base, downloadUrl, token);
  } finally {
    try {
      // Later specs on the same stack read the smoke book: give it back its folder first, so a
      // failed evidence write cannot skip it
      setFolder(dir);
      asApp(`rm -rf ${q(singleDir)} ${q(zipDir)}`);
    } finally {
      writeEvidence('download-wire/headers.json', heads);
      writeEvidence('download-wire/timing.json', { requestId, singleDir, zipDir, size: SIZE, fileSha, cases: timing });
    }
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

  // W4: methods other than GET and HEAD run no check and send no body.
  const methods: [string, number, string | undefined, number][] = [
    ['OPTIONS', 204, 'GET, HEAD, OPTIONS', 0],
    ['POST', 405, undefined, 0],
    // Main answered TRACE with Next's 500 "Internal Server Error" before the move (Next refused it before the route).
    ['TRACE', 400, undefined, 0],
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
  const sizeWarnings = log.filter((l) => /exceeds \d+ ?MB/.test(l));
  const anyTokenParam = log.filter((l) => l.includes('token='));
  // Lines with any token= are kept as evidence with every value cut out
  const redactLine = (l: string) => l.split(tokenTail).join('<token-tail>').replace(/token=[^&\s"'\\]*/g, 'token=<redacted>').slice(0, 300);
  timing.W5 = { logLines: log.length, tokenLines: tokenLines.length, sizeWarnings: sizeWarnings.length, anyTokenParam: anyTokenParam.map(redactLine) };
  expect.soft(tokenLines.length, 'W5 log lines holding the download token').toBe(0);
  expect.soft(sizeWarnings.length, 'W5 log lines with Next\'s size warning (exceeds <n>MB)').toBe(0);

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

  // W6-id: a second id in the query does not move the request off the path's id
  const w6id = await rawRequest(base, 'GET', `/api/requests/${requestId}/download?id=${OTHER_REQUEST_ID}&token=${encodeURIComponent(token)}`);
  record('W6-id-in-query', w6id, token);
  expect.soft(w6id.status, 'W6-id status (the path id wins)').toBe(200);
  expect.soft(header(w6id, 'content-length'), 'W6-id content-length').toBe(String(SIZE));
  expect.soft(w6id.sha256, 'W6-id sha256').toBe(fileSha);

  // W8: the trailing-slash form gets Next's redirect; it is not followed
  const w8 = await rawRequest(base, 'GET', `/api/requests/${requestId}/download/?token=${encodeURIComponent(token)}`);
  record('W8-trailing-slash', w8, token);
  expect.soft(w8.status, 'W8 status').toBe(308);
  expect.soft((header(w8, 'location') ?? '').split('?')[0], 'W8 location path').toBe(`/api/requests/${requestId}/download`);

  // W7: 404s keep their status and type next to a Pages API route
  for (const [name, path] of [['page', '/no-such-page'], ['api', '/api/no-such-route']]) {
    const res = await rawRequest(base, 'GET', path);
    record(`W7-${name}`, res, token);
    expect.soft(res.status, `W7 ${name} status`).toBe(404);
    expect.soft(header(res, 'content-type') ?? '', `W7 ${name} content-type`).toMatch(/^text\/html/);
  }
}

async function runZipCases(base: string, downloadUrl: string, token: string) {
  // Z1: a zip GET is sent chunked, with no length
  const z1 = await rawRequest(base, 'GET', downloadUrl, GZIP_ACCEPT);
  record('Z1-zip-get', z1, token);
  expect.soft(z1.status, 'Z1 status').toBe(200);
  expect.soft(header(z1, 'content-type'), 'Z1 content-type').toBe('application/zip');
  expect.soft(header(z1, 'content-length'), 'Z1 content-length').toBeUndefined();
  expect.soft(header(z1, 'transfer-encoding'), 'Z1 transfer-encoding').toBe('chunked');
  expect.soft(header(z1, 'content-encoding'), 'Z1 content-encoding').toBeUndefined();
  expect.soft(header(z1, 'content-disposition'), 'Z1 content-disposition').toMatch(/^attachment; filename=".*\.zip"/);
  expect.soft(z1.body.subarray(0, 2).toString('latin1'), 'Z1 body is a zip').toBe('PK');

  // Z2: HEAD sends the Z1 headers, less framing, and no body
  const z2 = await rawRequest(base, 'HEAD', downloadUrl, GZIP_ACCEPT);
  record('Z2-zip-head', z2, token);
  expect.soft(z2.status, 'Z2 status').toBe(200);
  expect.soft(header(z2, 'content-length'), 'Z2 content-length').toBeUndefined();
  expect.soft(headerMap(z2, ['date', 'keep-alive', 'transfer-encoding']), 'Z2 header map equals Z1 less framing')
    .toEqual(headerMap(z1, ['date', 'keep-alive', 'transfer-encoding']));
  expect.soft(z2.wireBodyBytes, 'Z2 body bytes').toBe(0);
}

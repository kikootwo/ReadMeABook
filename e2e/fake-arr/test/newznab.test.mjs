/**
 * Component: E2E fake Newznab server unit tests (node:test, host-run, real HTTP on ephemeral ports)
 * Documentation: documentation/testing/e2e-harness.md
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeArr } from '../src/server.js';
import { loadConfig } from '../src/state.js';
import { generate } from '../../fixtures/generate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const E2E = path.resolve(HERE, '../..');
const KEY = 'test-canary-key';
const TOKEN = 'test-control-token-0123456789';

let tmp;
let fa;
let cfg;

const nz = (query) => fetch(`http://127.0.0.1:${cfg.ports.newznab}/api?${query}`, { redirect: 'manual' });
const control = (p, body) =>
  fetch(`http://127.0.0.1:${cfg.ports.control}/__control${p}`, {
    method: 'POST',
    headers: { 'x-control-token': TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

async function loadDef(def) {
  const res = await control('/scenario', { definition: { name: 'nz-test', book: 'phm', ...def } });
  assert.equal(res.ok, true, JSON.stringify(res));
}

const usenet = (id, extra = {}) => ({ id, protocol: 'usenet', title: `{{author}} - {{title}} [M4B] ${id}`, fixture: 'phm-m4b', ...extra });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-nz-'));
  await generate({
    out: path.join(tmp, 'fixtures'),
    manifest: path.join(E2E, 'fixtures', 'manifest.json'),
    metadata: path.join(E2E, 'fixtures', 'test', 'offline-metadata.json'),
    ffmpeg: process.env.FFMPEG || 'ffmpeg',
  });
  fs.mkdirSync(path.join(tmp, 'downloads'));
  cfg = loadConfig({
    PROWLARR_API_KEY: KEY,
    FIXTURES_DIR: path.join(tmp, 'fixtures'),
    SCENARIOS_DIR: path.join(E2E, 'scenarios'),
    DOWNLOADS_DIR: path.join(tmp, 'downloads').split(path.sep).join('/'),
    MEDIA_DIR: path.join(tmp, 'media').split(path.sep).join('/'),
    PUBLIC_HOST: '127.0.0.1',
    TRACKER_HOST: 'localhost',
    PROWLARR_PORT: '0', NEWZNAB_PORT: '0', TRACKER_PORT: '0', QBIT_PORT: '0', SAB_PORT: '0', PLEX_PORT: '0', METADATA_PORT: '0', CONTROL_PORT: '0', SINKHOLE_PORT: '0',
    SCENARIO: 'newznab',
    CONTROL_TOKEN: TOKEN,
  });
  fa = await startFakeArr(cfg);
});

after(async () => {
  await fa?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('newznab: caps answers without a key, with the server title and audiobook categories', async () => {
  const res = await nz('t=caps');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /<caps>/);
  assert.match(body, /<server [^>]*title="E2E Newznab"/);
  assert.match(body, /<subcat id="3030"/);
  assert.match(body, /<category id="7000"/);
});

test('newznab: Prowlarr paths are not found, so detection falls through to caps', async () => {
  const res = await fetch(`http://127.0.0.1:${cfg.ports.newznab}/api/v1/indexer`, { headers: { 'X-Api-Key': KEY } });
  assert.equal(res.status, 404);
});

test('newznab: a search without the key gets the credentials error with HTTP 200', async () => {
  const res = await nz('t=search&cat=3030&limit=1');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<error code="100" description="Incorrect user credentials"\/>/);
});

test('newznab: search returns an RSS feed whose links carry the key on the tracker origin, never this one', async () => {
  await control('/scenario', { name: 'newznab' });
  const res = await nz(`t=search&q=${encodeURIComponent('Fixture Book One')}&cat=3030&limit=100&extended=1&apikey=${KEY}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /xmlns:newznab=/);
  assert.equal((body.match(/<item>/g) || []).length, 1);
  assert.match(body, /<newznab:attr name="guid" value="nz-good"\/>/);
  assert.match(body, /<newznab:attr name="size" value="\d+"\/>/);
  assert.match(body, new RegExp(`<guid isPermaLink="true">http://127.0.0.1:${cfg.ports.newznab}/details/nz-good</guid>`));
  const link = /<link>([^<]+)<\/link>/.exec(body)[1].replace(/&amp;/g, '&');
  const u = new URL(link);
  assert.equal(u.host, `localhost:${cfg.ports.tracker}`);
  assert.equal(u.searchParams.get('t'), 'get');
  assert.equal(u.searchParams.get('id'), 'nz-good');
  assert.equal(u.searchParams.get('apikey'), KEY);
  assert.match(body, new RegExp(`<enclosure url="http://localhost:${cfg.ports.tracker}/api\\?t=get&amp;id=nz-good&amp;apikey=${KEY}"`));
});

test('newznab: a query that matches nothing gives an empty feed; an RSS poll (no q) lists usenet releases only', async () => {
  await loadDef({ releases: [usenet('u1'), { id: 't1', title: '{{author}} - {{title}} torrent', fixture: 'phm-mp3' }] });
  const none = await (await nz(`t=search&q=zzzunknownzzz&apikey=${KEY}`)).text();
  assert.match(none, /<channel>/);
  assert.equal((none.match(/<item>/g) || []).length, 0);
  const rss = await (await nz(`t=search&cat=3030&apikey=${KEY}`)).text();
  assert.equal((rss.match(/<item>/g) || []).length, 1);
  assert.match(rss, /value="u1"/);
});

test('newznab: queryErrors answers an <error> and queryStatuses an HTTP status for a matching query', async () => {
  await loadDef({
    newznab: { queryErrors: [{ contains: 'refuse me', code: 501, description: 'Search refused by scenario' }], queryStatuses: [{ contains: 'break me', status: 500 }] },
    releases: [usenet('u1')],
  });
  const err = await nz(`t=search&q=${encodeURIComponent('please refuse me')}&apikey=${KEY}`);
  assert.equal(err.status, 200);
  assert.match(await err.text(), /<error code="501" description="Search refused by scenario"\/>/);
  assert.equal((await nz(`t=search&q=${encodeURIComponent('Break Me now')}&apikey=${KEY}`)).status, 500);
});

test('newznab: t=get needs the key and serves the NZB with or without Content-Disposition', async () => {
  await loadDef({ releases: [usenet('u1')] });
  assert.equal((await nz('t=get&id=u1')).status, 401);
  assert.equal((await nz('t=get&id=u1&apikey=wrong')).status, 401);
  const withCd = await nz(`t=get&id=u1&apikey=${KEY}`);
  assert.equal(withCd.status, 200);
  assert.match(withCd.headers.get('content-disposition') || '', /attachment; filename=".+\.nzb"/);
  assert.match(await withCd.text(), /x-fake-arr-release">u1</);

  await loadDef({ newznab: { contentDisposition: false }, releases: [usenet('u1')] });
  const noCd = await nz(`t=get&id=u1&apikey=${KEY}`);
  assert.equal(noCd.status, 200);
  assert.equal(noCd.headers.get('content-disposition'), null);
  assert.match(await noCd.text(), /x-fake-arr-release">u1</);
  assert.match(await (await nz(`t=get&id=missing&apikey=${KEY}`)).text(), /<error code="300"/);
});

test('newznab: grab.redirects send t=get to the tracker hop, which serves the NZB without the key', async () => {
  await loadDef({ releases: [usenet('u-hop', { grab: { redirects: ['tracker'] } })] });
  const first = await nz(`t=get&id=u-hop&apikey=${KEY}`);
  assert.equal(first.status, 302);
  const location = first.headers.get('location');
  assert.equal(location, `http://localhost:${cfg.ports.tracker}/t/u-hop/0`);
  const hop = await fetch(location.replace('localhost', '127.0.0.1'));
  assert.equal(hop.status, 200);
  assert.match(await hop.text(), /x-fake-arr-release">u-hop</);
  const recorded = fa.state.records.filter((r) => r.service === 'tracker' && r.path === '/t/u-hop/0');
  assert.equal(recorded.length, 1);
  assert.equal(JSON.stringify(recorded[0]).includes(KEY), false);
});

test('newznab: requests are recorded under the newznab service with the listener port', async () => {
  await nz('t=caps');
  const last = fa.state.records.filter((r) => r.service === 'newznab').at(-1);
  assert.equal(last.listener, cfg.ports.newznab);
  assert.equal(last.query.t, 'caps');
  assert.match((await (await nz(`t=nonsense&apikey=${KEY}`)).text()), /<error code="202"/);
});

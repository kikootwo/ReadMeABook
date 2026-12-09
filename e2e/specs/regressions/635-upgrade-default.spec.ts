/**
 * Component: E2E regression #635 across an upgrade (an existing install stays on Prowlarr)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * run.mjs --upgrade-from <tag> --upgrade-specs 635-upgrade-default --offline-fixtures --overrides abs-fake-metadata
 *   seed (release image): bootstrap's Prowlarr install, no server type key; a martian request parked
 *   in awaiting_search (every search fails), so verify adds no request row (run.mjs compares counts).
 *   verify (branch image, same volumes): still no `prowlarr_server_type` row; an interactive search
 *   returns fake Prowlarr's results through /api/v1/search; a priority-only Indexers save (URL and
 *   key unchanged, as the Settings page sends it) probes nothing and writes no type row. No `t=caps`
 *   request reaches any fake listener.
 */

import { test, expect } from '@playwright/test';
import { ctl, execBridgeAvailable, EXEC_BRIDGE_SKIP, fakeArr, waitFor, writeEvidence, Rmab, type Book, type Recorded } from '../../lib/harness';
import { psql, sqlStr } from './242-helpers';

const phase = process.env.E2E_PHASE;
const DIR = '635-upgrade';

test.skip(!execBridgeAvailable(), EXEC_BRIDGE_SKIP);
test.skip(phase !== 'upgrade-seed' && phase !== 'upgrade-verify', '635-upgrade-default only runs via run.mjs --upgrade-from --upgrade-specs');

const typeRows = () => psql(`select count(*) from configuration where key = 'prowlarr_server_type'`);
const lastSeq = async () => (await fakeArr.requests()).reduce((max, r) => Math.max(max, r.seq), 0);
const since = async (seq: number) => (await fakeArr.requests()).filter((r) => r.seq > seq);
const caps = (records: Recorded[]) => records.filter((r) => r.query.t === 'caps' || r.service === 'newznab');
const RELEASE = { id: 'good', title: '{{author}} - {{title}} [M4B]', fixture: 'martian-m4b', sizeMB: 300, seeders: 20 };

async function loadDefinition(definition: Record<string, unknown>) {
  const res = await ctl('/scenario', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ definition }) });
  expect(res.ok, await res.clone().text()).toBe(true);
}

test('635 upgrade-seed: the release image has a Prowlarr install, no server type key and a parked request', async () => {
  test.skip(phase !== 'upgrade-seed');
  test.setTimeout(240_000);
  const row = psql(`select coalesce(value,'') from configuration where key = 'prowlarr_url'`);
  const book: Book = (await fakeArr.books()).martian;
  await loadDefinition({ name: 'all-fail-635-upgrade', book: 'martian', search: { statuses: [400] }, releases: [RELEASE] });
  const rmab = await Rmab.loginAdmin();
  const requestId = (await rmab.requestBook(book)).request.id;
  await waitFor('request parked', async () => psql(`select status from requests where id = ${sqlStr(requestId)}`) === 'awaiting_search', { timeoutMs: 180_000, intervalMs: 2_000 });
  writeEvidence(`${DIR}-seed.json`, { prowlarrUrl: row, typeRows: typeRows(), requestId });
  expect(row).toBe('http://fake-arr:9696');
  expect(typeRows()).toBe('0');
});

test('635 upgrade-verify: searches still go to Prowlarr, a priority-only save probes nothing, no type row', async () => {
  test.skip(phase !== 'upgrade-verify');
  test.setTimeout(300_000);
  const start = await lastSeq();
  expect(typeRows()).toBe('0');

  // The martian request parked before the upgrade, searched interactively with the release listed
  const book: Book = (await fakeArr.books()).martian;
  const rmab = await Rmab.loginAdmin();
  const requestId = psql(`select id from requests where status = 'awaiting_search' order by created_at desc limit 1`);
  expect(requestId).not.toBe('');
  await loadDefinition({ name: 'listed-635-upgrade', book: 'martian', releases: [RELEASE] });
  const search = await rmab.post<{ results: { title: string; downloadUrl?: string }[] }>(`/api/requests/${requestId}/interactive-search`, {});
  const afterSearch = await since(start);

  // A priority-only Indexers save, as the Settings page sends it: the saved URL and the masked key
  const settings = await rmab.get<{ prowlarr: { url: string; apiKey: string; serverType?: string } }>('/api/admin/settings');
  const list = await rmab.get<{ indexers: { id: number; priority: number }[]; flagConfigs: unknown[] }>('/api/admin/settings/prowlarr/indexers');
  const saveSeq = await lastSeq();
  const put = await rmab.raw('PUT', '/api/admin/settings/prowlarr', { url: settings.prowlarr.url, apiKey: settings.prowlarr.apiKey });
  const putBody = await put.json().catch(() => ({}));
  const indexers = await rmab.raw('PUT', '/api/admin/settings/prowlarr/indexers', {
    indexers: list.indexers.map((i) => ({ ...i, enabled: true, priority: i.id === 1 ? i.priority + 1 : i.priority })),
    flagConfigs: list.flagConfigs,
  });
  const afterSave = await since(saveSeq);
  const all = await since(start);
  const result = {
    typeRows: typeRows(),
    settingsServerType: settings.prowlarr.serverType,
    results: search.results.map((r) => ({ title: r.title, origin: r.downloadUrl ? new URL(r.downloadUrl).origin : null })),
    prowlarrSearches: afterSearch.filter((r) => r.service === 'prowlarr' && r.path === '/api/v1/search').length,
    save: { status: put.status, body: putBody, indexers: indexers.status, requestsDuringSave: afterSave.map((r) => `${r.service} ${r.path} ${r.query.t ?? ''}`) },
    capsCalls: caps(all).length,
  };
  writeEvidence(`${DIR}-verify.json`, result);

  expect(result.settingsServerType).toBe('prowlarr');
  expect(result.results.map((r) => r.title)).toEqual([`${book.author} - ${book.title} [M4B]`]);
  expect(result.results[0].origin).toBe('http://fake-arr:9696');
  expect(result.prowlarrSearches).toBeGreaterThan(0);
  expect(put.ok).toBe(true);
  expect(putBody).toMatchObject({ success: true, serverType: 'prowlarr', indexersCleared: false });
  expect(indexers.ok).toBe(true);
  expect(afterSave.filter((r) => r.service === 'newznab' || r.query.t === 'caps')).toEqual([]);
  expect(result.capsCalls).toBe(0);
  expect(typeRows()).toBe('0');
});

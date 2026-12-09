/**
 * Component: E2E fake Newznab server (one indexer, Usenet only) on its own listener
 * Documentation: documentation/testing/e2e-harness.md
 *
 * Derived from src/lib/integrations/newznab.service.ts (caps, key check, search, RSS) and the
 * `t=get` NZB fetch through download-source.ts. Serves the loaded scenario's usenet releases.
 * Its key is the Prowlarr canary key, so the log-canary scan and keyLeaks() cover it.
 *
 * Like a real indexer, each item's <link> and <enclosure> carry the key; here they point at the
 * foreign tracker origin, so RMAB must rebuild the link on this origin (it never keeps the feed's).
 *
 * Scenario knobs (`newznab` object):
 * - contentDisposition: false   `t=get` answers without a Content-Disposition header
 * - queryErrors [{contains, code, description}]   a matching `q` gets that <error> (HTTP 200)
 * - queryStatuses [{contains, status}]   a matching `q` gets that HTTP status (e.g. 500)
 */

import { sendBuffer, sendText, notFound } from './http-util.js';
import { hopLocation, matchesQuery, nextStatus } from './prowlarr.js';

export const NEWZNAB_TITLE = 'E2E Newznab';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function sendXml(res, status, xml) {
  res.writeHead(status, { 'Content-Type': 'application/xml; charset=utf-8' });
  res.end(`<?xml version="1.0" encoding="UTF-8"?>${xml}`);
}

const errorXml = (code, description) => `<error code="${esc(code)}" description="${esc(description)}"/>`;

function capsXml() {
  return (
    `<caps><server version="1.0" title="${NEWZNAB_TITLE}" strapline="fake-arr"/>` +
    `<limits max="100" default="100"/>` +
    `<searching><search available="yes" supportedParams="q"/><book-search available="yes" supportedParams="q,author,title"/></searching>` +
    `<categories>` +
    `<category id="3000" name="Audio"><subcat id="3030" name="Audiobook"/></category>` +
    `<category id="7000" name="Books"><subcat id="7020" name="EBook"/></category>` +
    `</categories></caps>`
  );
}

/** The key-carrying link a real indexer embeds, on the foreign tracker origin (never to be followed) */
function feedLink(state, release) {
  const { trackerHost, ports, prowlarrApiKey } = state.config;
  return `http://${trackerHost}:${ports.tracker}/api?t=get&id=${encodeURIComponent(release.id)}&apikey=${encodeURIComponent(prowlarrApiKey)}`;
}

function itemXml(state, release) {
  const { publicHost, ports } = state.config;
  const link = feedLink(state, release);
  const category = release.categories[0] ?? 3030;
  return (
    `<item><title>${esc(release.title)}</title>` +
    `<guid isPermaLink="true">http://${publicHost}:${ports.newznab}/details/${esc(release.id)}</guid>` +
    `<link>${esc(link)}</link>` +
    `<comments>http://${publicHost}:${ports.newznab}/details/${esc(release.id)}#comments</comments>` +
    `<pubDate>${new Date(release.publishDate || '2026-09-01T00:00:00Z').toUTCString()}</pubDate>` +
    `<category>Audio &gt; Audiobook</category>` +
    `<enclosure url="${esc(link)}" length="${release.sizeBytes}" type="application/x-nzb"/>` +
    `<newznab:attr name="category" value="${category}"/>` +
    `<newznab:attr name="size" value="${release.sizeBytes}"/>` +
    `<newznab:attr name="guid" value="${esc(release.id)}"/>` +
    `</item>`
  );
}

function feedXml(state, releases) {
  return (
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">` +
    `<channel><title>${NEWZNAB_TITLE}</title><description>fake-arr Newznab feed</description>` +
    `<newznab:response offset="0" total="${releases.length}"/>` +
    `${releases.map((r) => itemXml(state, r)).join('')}</channel></rss>`
  );
}

const byQuery = (rules, query) =>
  (rules || []).find((r) => query && String(query).toLowerCase().includes(String(r.contains).toLowerCase()));

function handleSearch(state, res, url) {
  const knobs = state.scenario.newznab || {};
  const query = url.searchParams.get('q');
  const status = byQuery(knobs.queryStatuses, query);
  if (status) return sendText(res, status.status, `scenario query status ${status.status}`);
  const error = byQuery(knobs.queryErrors, query);
  if (error) return sendXml(res, 200, errorXml(error.code ?? 900, error.description ?? 'scenario error'));

  const categories = String(url.searchParams.get('cat') || '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  const limit = Number(url.searchParams.get('limit'));
  let releases = [...state.releases.values()]
    .filter((r) => r.protocol === 'usenet' && !r.unlisted)
    // An RSS poll (no q) leaves out releases hidden from RSS, like the Prowlarr RSS feed
    .filter((r) => query !== null || !r.hideFromRss)
    // A parent category (3000) also matches its subcategories (3030), as on real indexers
    .filter((r) => categories.length === 0 || r.categories.some((c) => categories.includes(c) || categories.includes(Math.floor(c / 1000) * 1000)))
    .filter((r) => query === null || matchesQuery(r, query));
  if (limit > 0) releases = releases.slice(0, limit);
  return sendXml(res, 200, feedXml(state, releases));
}

function serveNzb(state, res, release) {
  const knobs = state.scenario.newznab || {};
  const headers = knobs.contentDisposition === false ? {} : { 'Content-Disposition': `attachment; filename="${release.name}.nzb"` };
  return sendBuffer(res, 200, release.nzbFile, 'application/x-nzb', headers);
}

function handleGet(state, res, url, keyOk) {
  if (!keyOk) return sendText(res, 401, 'invalid api key');
  const release = state.releases.get(url.searchParams.get('id') || '');
  if (!release || release.protocol !== 'usenet') return sendXml(res, 200, errorXml(300, 'No such item'));
  const status = nextStatus(release.grab.statuses, release.grabAttempts);
  release.grabAttempts += 1;
  if (status !== 200) return sendText(res, status, `scenario status ${status}`);
  const hops = release.grab.redirects || [];
  if (hops.length > 0) {
    res.writeHead(302, { Location: hopLocation(state, release, hops[0], 0) });
    return res.end();
  }
  return serveNzb(state, res, release);
}

export function handleNewznab(state, req, res, url) {
  if (url.pathname.startsWith('/details/')) return sendText(res, 200, 'fake-arr Newznab details page');
  if (url.pathname !== '/api' || req.method !== 'GET') return notFound(res);
  const t = url.searchParams.get('t');
  // Caps needs no key, like real indexers
  if (t === 'caps') return sendXml(res, 200, capsXml());
  const keyOk = url.searchParams.get('apikey') === state.config.prowlarrApiKey;
  if (t === 'get') return handleGet(state, res, url, keyOk);
  if (t === 'search' || t === 'book') {
    if (!keyOk) return sendXml(res, 200, errorXml(100, 'Incorrect user credentials'));
    return handleSearch(state, res, url);
  }
  return sendXml(res, 200, errorXml(202, `No such function (${t ?? 'none'})`));
}

# Newznab Server (in place of Prowlarr)

**Status:** ✅ Implemented | One Newznab indexer or NZBHydra2 at the Prowlarr URL, Usenet only

## Overview
Settings → Indexers (and the wizard) accept a Newznab server's URL and key in the Prowlarr fields. The server decides the type at Test and at save; runtime code reads the stored type and never probes. Screens keep the Prowlarr wording.

## Key Details
- **Config key:** `prowlarr_server_type` = `prowlarr` | `newznab` (`src/lib/utils/indexer-server-type.ts`). `parseServerType` gives `newznab` only for exactly `'newznab'`; absent, empty or anything else is Prowlarr (no migration, no env var). Read by `getProwlarrConnection()` → `serverType`
- **Detection** (`src/lib/integrations/indexer-server-detect.ts`, ~15 s per request):
  1. `GET {base}/api/v1/indexer` (Prowlarr, as always). A list → `prowlarr`; caps is never asked
  2. Only when that address answered but not as Prowlarr (HTTP error status, or a 200 that is not a list): `t=caps`. A `<caps>` root → key check (`t=search&cat=3030&limit=1`) → `newznab`
  3. Otherwise the original Prowlarr error (`Failed to get indexers from Prowlarr`). No answer (refused, timeout, DNS) → no caps request
- **Writes** (`src/lib/integrations/indexer-server-config.ts`; URL, key, type and indexers in one `prisma.$transaction`, caches cleared):
  - Admin `PUT /api/admin/settings/prowlarr`: probes only when the URL changed, a new key was entered, or the body has `redetect: true` (client: its last test found another type than the saved one). A priority-only save contacts nothing new
  - Probe confirmed + type changed → type written, `prowlarr_indexers = '[]'` (`indexersCleared: true`). Prowlarr ids mean nothing on a Newznab server, and the reverse
  - Probe not confirmed (no answer, refused key) → stored type and indexers kept, `serverTypeConfirmed: false`, message asks to test and save again
  - An install without the key that detects Prowlarr gets no type row
  - Wizard `POST /api/setup/complete` (`saveSetupIndexerServer`): probes once; unconfirmed → no type row (Prowlarr)
- **URL rule:** test, admin save and setup complete refuse a URL with `?` or `#` (`indexerUrlProblem`, 400)
- **Backend** (`src/lib/integrations/newznab.service.ts`, `NewznabBackend`): `GET {base}/api` (or `{base}` when the base path already ends in `/api`, any case). Every request: `maxRedirects: 0` (a 3xx fails: "the server redirected; enter the final address"), key only as the `apikey` query param, never a header. Configured `user:pass@` is used on requests only. Logs only scheme + host and an error message
- **ProwlarrService on a Newznab install:** one facade, callers unchanged
  - `search`: `[]` without a request when `indexerIds` lacks 1; `t=search&q&cat&limit=100&extended=1`, then the shared protocol/minSeeders/maxResults filters (no Usenet client → no results)
  - `getIndexers`: `[{ id: 1, name: <caps title or host name>, protocol: 'usenet', capabilities.supportsRss: true }]`, after the key check
  - `testConnection`: caps. `getRssFeed(1)`: search without `q`, `cat=3030`; other ids → `[]`
- **Feed parser** (`src/lib/integrations/newznab-feed.ts`, `parseFeed`): shared with Prowlarr RSS. Newznab mode reads every value as text (21-digit ids stay exact), skips items without title or id, returns `<error>` (key stripped) and `hasChannel`. Release id: link `id` param → guid `id` param → `newznab:attr guid` → guid's last path segment. `guid`/`comments` pass through `stripApiKey`
- **Download links:** `{protocol}//{host}{apiPath}?t=get&id={encodeURIComponent(id)}`, built from the parsed base without credentials. The feed's own link (real indexers embed the key) is never stored, logged or followed. Key rule per type: [download-clients.md](download-clients.md#source-fetch--prowlarr-key-scoping)
- **NZB upload name:** a `t=get` link without Content-Disposition uploads `<release title>.nzb` (`/ \ : * ? " < > |` and control characters removed, 150 chars max; `src/lib/integrations/nzb-filename.ts`)

## API/Interfaces
| Route | Newznab additions |
|---|---|
| `POST /api/admin/settings/test-prowlarr`, `/api/setup/test-prowlarr` | `{ success, serverType, serverName?, indexerCount, totalIndexers, indexers: [{ id, name, protocol, supportsRss }] }`; `serverName` only for newznab |
| `GET /api/admin/settings` | `prowlarr: { url, apiKey, serverType }` |
| `PUT /api/admin/settings/prowlarr` | body `{ url, apiKey, redetect? }` → `{ success, message, serverType, indexersCleared, serverTypeConfirmed }` |
| `PUT /api/admin/settings/prowlarr/indexers` | Newznab install keeps only id 1 |

## Error Texts
| Where | Newznab | Prowlarr (unchanged) |
|---|---|---|
| search | `Indexer search failed: <server>: <desc>` | `Failed to search Prowlarr: …` |
| RSS | `Failed to get RSS feed: <server>: <desc>` | same prefix |
| test, key refused | `<server>: <desc>`; `<server> did not return a search result feed` | `Failed to get indexers from Prowlarr` |
| indexers GET `error` | `Failed to fetch indexers from the Newznab server` | `Failed to fetch Prowlarr indexers` |
| missing key | `Indexer server API key not configured` | `Prowlarr API key not configured` |
| NZB fetch refused / timed out | `Is the Newznab server running?` / `Check the Newznab server URL and network.` | `Is Prowlarr running?` / `Check Prowlarr URL and network.` |

## Critical Issues
- A Newznab admin whose server is down at save keeps the stored type (`serverTypeConfirmed: false`); test again and save (the client sends `redetect`)
- Tested against a fake Newznab server only

## Related: [prowlarr.md](prowlarr.md), [download-clients.md](download-clients.md), [settings-pages.md](../settings-pages.md)

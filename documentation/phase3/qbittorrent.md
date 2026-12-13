# qBittorrent Integration

**Status:** ✅ Implemented

Free, open-source BitTorrent client with comprehensive Web API.

## Enterprise Torrent Addition

**Responses:** `/api/v2/torrents/add` returns legacy `Ok.` text, or a JSON receipt from qBittorrent 5.2.

- Magnet and file uploads both accept `Ok.` (older clients).
- JSON must confirm one of the torrent's IDs (case-insensitive): `success_count: 1`, `failure_count: 0`, `pending_count: 0`, one `added_torrent_ids` entry equal to qBittorrent's ID (truncated v2 for a hybrid) or the v1 hash.
- Pending, malformed, mismatched and rejected bodies stay errors; HTTP 200 alone does not confirm the add.
- Hashes, IDs and add answers: `src/lib/integrations/qbittorrent-ids.ts` (`acceptedAddId()`, `lookupTorrent()`); hash parsing shared with Transmission and Deluge lives in `torrent-ids.ts` (`magnetHashes()`, `torrentFileHashes()`, `candidateIds()`), re-exported by `qbittorrent-ids.ts`. `Ok.` resolves to v1; for a hybrid RMAB then looks up the v2 ID (libtorrent 2 lists it there, 1.2 by v1; not listed yet → v1).
- Already in qBittorrent (pre-check by each candidate ID, `GET torrents/info?hashes=`; then, for every add, one full list matching `hash`/`infohash_v1` against every candidate, since the torrent may be listed under another ID (a hybrid under its v2 ID; a magnet with a different `btmh`; a btmh-only magnet whose truncated v2 equals a hybrid's v1) and qBittorrent up to 5.1 can answer `Ok.` to that duplicate; cost: one full list per add, only when the filtered lookups miss) → `{ id, alreadyInClient: true }`, no add.
- The magnet sent is the decoded string that was parsed (`decodedMagnet()`: `&amp;` → `&`).
- Full list unreadable at the pre-check (non-200, timeout, not a list) → fail closed: nothing added, `TorrentListUnavailableError` "Couldn't read qBittorrent's torrent list to check for an existing copy" (one error log line). A client error, not a source error: no other release is tried; the request's normal retry applies. HTTP 403 with credentials set: one re-login, then the add is retried; without credentials (auth-optional) a 403 fails the add closed with the generic `Failed to add torrent to qBittorrent`.
- A rejected add (`Fails.`, a rejected JSON receipt, or HTTP 409 from 5.2) re-checks the hash once: present → taken over (`alreadyInClient: true`, warn); absent → error as before ([download-clients.md](./download-clients.md#torrent-ownership-423)).
- `probeDownload(hash)`: strict lookup for the seeding cleanup, no not-found retries: one lookup by ID, plus one unfiltered lookup when that answer is an empty list (`qbittorrentProbeList()` validates both); `added_on` → `DownloadInfo.addedAt`.
- Add result: `{ id, alreadyInClient, infoHash }`; `infoHash` (v1) is `DownloadHistory.torrentHash` for hybrids unless Prowlarr supplied an infohash.

**Solution (Professional):**

**Magnet Links:**
1. Extract `btih` (v1; hex, or base32 of any case → hex) and `btmh` (v2) from the magnet URI
2. Upload via `urls` parameter
3. Return qBittorrent's ID (section above)

**Torrent Files:**
1. Download .torrent file to memory
2. Parse with `parse-torrent` (bencode decoder)
3. Extract v1 (SHA-1 of the info dict) and, when `meta version` is 2, v2 (SHA-256)
4. Upload file content via `torrents` parameter (multipart/form-data)
5. Return qBittorrent's ID (section above)

**Benefits:** Deterministic, no race conditions, works with Docker networking, handles expired URLs

## API Endpoints

**Base:** `http://qbittorrent:8080/api/v2`
**Auth:** Cookie-based (login required)

**POST /auth/login** - Get session cookie
**POST /torrents/add** - Add torrent (supports `urls` and `torrents` params, `savepath` override)
**GET /torrents/info?hashes={hash}** - Get status/progress. Matches qBittorrent's ID only; RMAB matches `hash` or `infohash_v1`, and an empty answer gets one unfiltered lookup (once per `getDownload()` call; concurrent callers share it). The learned ID is kept in memory (max 5000) and sent by every action (pause, resume, delete, setCategory, files); never `all` or a `|` list
**POST /torrents/pause** - Pause torrent
**POST /torrents/resume** - Resume
**POST /torrents/delete** - Delete torrent
**GET /torrents/files** - Get file list
**POST /torrents/createCategory** - Create category with save path
**POST /torrents/editCategory** - Update category save path
**POST /torrents/setCategory** - Set category for torrent

## Config

**Required (database only, no env fallbacks):**
- `download_client_url` - qBittorrent Web UI URL (supports HTTP and HTTPS)
- `download_client_username` - qBittorrent username
- `download_client_password` - qBittorrent password
- `download_dir` - Base download save path (joined with per-client `customPath` if configured)

**Optional (SSL/TLS):**
- `download_client_disable_ssl_verify` - Disable SSL certificate verification for HTTPS (boolean as string "true"/"false", default: "false")
  - Use when connecting to qBittorrent with self-signed certificates
  - ⚠️ Security warning: Only use on trusted private networks
  - Enhanced error messages guide users when SSL issues detected

**Optional (Remote Path Mapping):**
- `download_client_remote_path_mapping_enabled` - Enable path mapping (boolean as string "true"/"false")
- `download_client_remote_path` - Remote path prefix from qBittorrent
- `download_client_local_path` - Local path prefix for ReadMeABook

Validation: All required fields checked before service initialization. Path mapping fields validated when enabled.

**Singleton Invalidation:**
Service uses singleton pattern for performance. When settings change (via admin settings page), singleton is invalidated to force reload:
- `invalidateQBittorrentService()` called after updating paths or download client settings
- Forces service to re-read database config on next torrent addition
- Ensures category save path, credentials, and `customPath` resolution are always current
- Singleton getter resolves `customPath` from client config (consistent with manager's `createService()`)

## Category Management

**Category:** `readmeabook` by default, or the client's chosen category (#46). Created and synced only when it is RMAB's own (`readmeabook`, or `ownedCategory`); one that already existed in qBittorrent is never created or edited, and adds use Manual mode (`autoTMM=false` + `savepath` = RMAB's download folder). See [download-clients.md](download-clients.md#download-categories-46-579)
- `ensureCategory()` returns the category (exact name only: qBittorrent names are case-sensitive and RMAB creates that spelling, so another app's `Audiobooks` or a hand-made `ReadMeABook` is never edited) or `null` (not ensured, list unreadable or not a plain object, or not RMAB's own → Manual mode)
- `getCategories()` throws when qBittorrent can't be read

**Save Path Synchronization:**
- Category created/updated on every torrent addition
- Category save path synced with resolved download path (`download_dir` + per-client `customPath`)
- Handles config changes: if user changes `download_dir` or `customPath`, category updates automatically
- Uses both `createCategory` and `editCategory` APIs for reliability
- Remote path mapping applied after `customPath` resolution (outgoing: local → remote)
- Adds send `autoTMM=true`, no `savepath` (category path applies in any default mode); if the category can't be ensured: `autoTMM=false` + `savepath` (#326, `placementFields()`)
- Since v1.2.12 the category save path (RMAB's download directory, after remote path mapping) must be writable by qBittorrent, even when its default mode is Manual. With "Keep incomplete torrents in" set, qBittorrent moves a finished torrent there; if it can't, the files stay in the incomplete folder (see [Completion & Relocation Grace](#completion--relocation-grace))

**Why Both Create and Edit:**
1. Create: Ensures category exists (idempotent, won't fail if exists)
2. Edit: Updates save path to match current config (handles user changing settings)

This prevents issues where category retains old save path after user changes `download_dir` setting.

**Per-Client Custom Path:**
- If `customPath` is set (e.g., `torrents`), category save path becomes `/downloads/torrents`
- Remote path mapping applies to the resolved path: `reverseTransform(/downloads/torrents)` → remote equivalent
- See [download-clients.md](./download-clients.md#per-client-custom-download-path) for details

## Completion & Relocation Grace

`monitor-download.processor.ts`, on `completed`/`seeding` when the client reports `savePath` (qBittorrent only):
- **Relocated** (`content_path` equal to or under `save_path`, separator-agnostic, #209) → organize at once
- **Moving:** qBittorrent state `moving` maps to `downloading` → normal polling, no path wait counted
- **Not relocated:** grace of 5 re-checks at 2, 4, 6, 8, 10 s (30 s; `MAX_PATH_WAIT = 6`, payload `pathWaitCount`); it only bridges the gap between "finished" and `moving`
- **Grace exhausted** → one `warn`, then organize from `content_path` (remote path mapping applied) as usual:
  `qBittorrent finished the download but didn't move it from <downloadPath> to the save path <savePath>; RMAB is organizing it from the incomplete folder. Check that qBittorrent can write to that save path (RMAB's download directory, after remote path mapping).`
- Other clients (no `savePath`) organize at once

## Remote Path Mapping

**Use Case:** qBittorrent runs on different machine/container with different filesystem perspective.

**Example Scenario:**
- qBittorrent on Windows expects: `F:\Docker\downloads\completed\books`
- ReadMeABook inside Docker sees: `/downloads`
- Mapping: Remote `F:\Docker\downloads\completed\books` ↔ Local `/downloads`

**Configuration:**
1. Admin Settings → Download Client → Enable Remote Path Mapping
2. Enter remote path (as qBittorrent sees it, e.g., `F:\Docker\downloads\completed\books`)
3. Enter local path (as RMAB sees it, e.g., `/downloads`)
4. Test connection validates local path exists
5. Save settings

**Bidirectional Path Mapping:**

**1. Outgoing (RMAB → qBittorrent):** When adding torrents
- RMAB's download path: `/downloads`
- Translated to qBit's path: `F:\Docker\downloads\completed\books`
- Applied in `qbittorrent.service.ts` via `PathMapper.reverseTransform()`
- Ensures qBittorrent knows where to save files

**2. Incoming (qBittorrent → RMAB):** When processing completed downloads
- qBit reports: `F:\Docker\downloads\completed\books\Audiobook.Name`
- Translated to RMAB's path: `/downloads/Audiobook.Name`
- Applied in `monitor-download.processor.ts` via `PathMapper.transform()`
- Applied in `retry-failed-imports.processor.ts` for failed imports
- Ensures RMAB can find and organize files

**Implementation:**
- `PathMapper` utility (`src/lib/utils/path-mapper.ts`) handles transformation
- `transform()`: Remote → Local (qBit → RMAB)
- `reverseTransform()`: Local → Remote (RMAB → qBit)
- Uses simple prefix replacement with path normalization
- Preserves Windows backslashes when translating to Windows paths
- Graceful fallback: if path doesn't match prefix, returns unchanged

**Path Transformation Examples:**

```typescript
// Outgoing: RMAB → qBittorrent (when adding torrent)
localPath = "/downloads"
config = { remotePath: "F:\\Docker\\downloads\\completed\\books", localPath: "/downloads" }
remotePath = PathMapper.reverseTransform(localPath, config)
// Result: "F:\Docker\downloads\completed\books"

// Incoming: qBittorrent → RMAB (when processing completion)
qbPath = "F:\\Docker\\downloads\\completed\\books\\Audiobook.Name"
config = { remotePath: "F:\\Docker\\downloads\\completed\\books", localPath: "/downloads" }
organizePath = PathMapper.transform(qbPath, config)
// Result: "/downloads/Audiobook.Name"
```

**Validation:**
- Local path accessibility checked during test connection
- Prevents misconfiguration before save
- Warning shown for existing downloads (mapping only affects new downloads)

**Behavior:**
- Mapping only applies when enabled
- If path doesn't start with expected prefix, returns original (logs warning)
- Path normalization handles trailing slashes, backslashes, redundant separators
- Works with both `content_path` and constructed `save_path + name`
- Preserves native path separators (important for Windows)

## Data Models

```typescript
interface TorrentInfo {
  hash: string; // qBittorrent's ID: v1, or truncated v2 for hybrid/v2 (libtorrent 2, 4.4+); a btih-only magnet switches to it when metadata arrives
  infohash_v1?: string; // 4.4+, '' for v2-only
  name: string;
  size: number;
  progress: number; // 0.0-1.0
  dlspeed: number; // bytes/s
  upspeed: number;
  eta: number; // seconds
  state: TorrentState;
  category: string;
  savePath: string;
  completionDate: number;
}

type TorrentState =
  // Core states (*DL = download phase, *UP = upload/post-download phase)
  | 'downloading' | 'uploading'
  | 'stalledDL' | 'stalledUP'        // stalledUP → completed (download done)
  | 'pausedDL' | 'pausedUP'          // pausedUP → completed (download done, paused seeding)
  | 'queuedDL' | 'queuedUP'          // queuedUP → completed (download done)
  | 'checkingDL' | 'checkingUP'      // checkingUP → completed (download done, rechecking)
  | 'error' | 'missingFiles' | 'allocating'
  // Forced states (user clicked "Force Resume")
  | 'forcedDL' | 'forcedUP'          // forcedUP → completed (download done)
  // Metadata fetching
  | 'metaDL' | 'forcedMetaDL'
  // qBittorrent v5.0+ (renamed paused → stopped)
  | 'stoppedDL' | 'stoppedUP'        // stoppedUP → completed (download done)
  // Other
  | 'checkingResumeData' | 'moving';
```

## Critical Issues

- Pure v2 `.torrent` files (no `pieces`) fail in parse-torrent: unsupported.
- **Risk (#422):** earlier versions could record a duplicate of a user's hybrid as RMAB's (qBittorrent 4.4 on libtorrent 2 for an ordinary magnet; 4.5-5.1 only for a magnet whose `btmh` doesn't match its torrent): the add answered `Ok.`, the row is stored by v1 and the request failed. Those rows now resolve to the user's torrent, and only the ownership window (`torrent-ownership.ts`) guards them: v1.2.11 rows (`addedByRmab: true`) are owned when the torrent was added up to 24 h before the grab; older rows (`addedByRmab: null`) when it was added between 15 min before and 5 min after it. A delete, or an admin retry (`retry-download` picks the torrent back up, then the post-import category and the seeding cleanup act on it), can then reach the torrent and its files. No extra guard: "added at or after the row" would disown every legitimate old row (RMAB writes the row after its add).
- Known limit: a user's copy added from a v2-only magnet that has no metadata yet (`infohash_v1: ''`) is invisible to the pre-add full list. RMAB's add can then answer `Ok.`, and its `addedByRmab: true` row can resolve to the user's torrent; within the 24 h ownership window, a delete or the seeding cleanup can remove that torrent with its files (rare).
- Known limit: a btmh-only grab stores `torrentHash` = truncated v2, so the shared-torrent guard doesn't link it to a v1 row of the same hybrid; deleting one of two RMAB requests for that torrent can remove it while the other still uses it (both rows RMAB's own; rare).
- Known limit: after a legacy `Ok.`, a hybrid not listed yet is stored as v1; if it appears only after attempt 0's full list, that `getDownload` call returns null (attempts 1-3 filter by v1); the next monitor run finds it.
- Known limit: lookups match the stored or learned ID, never the row's `torrentHash`, so a row stored under a truncated v2 ID is lost if the client moves to a libtorrent 1.2 build.
- Known limit: the seeding cleanup keys `deletedHashes` by the raw stored ID, so sibling rows of one hybrid (v1 and v2 ID) take the probe → missing path (one extra full list; the soft-deleted request is hard-deleted one run later).

## Fixed Issues ✅
- **Login timeout:** the `/api/v2/auth/login` POST had no timeout (every other call uses `DOWNLOAD_CLIENT_TIMEOUT`, 60 s); a hung client held the job worker. Now 60 s too.

**1. Naive torrent identification** - Fixed with deterministic hash extraction
**2. Docker networking issues** - Fixed by downloading .torrent ourselves
**3. Duplicate detection** - Check if hash exists before adding; a torrent found there is recorded as not RMAB's and never removed (#423)
**4. Config fallbacks to env** - Removed, database only
**5. Unclear error messages** - List missing fields explicitly
**6. Race condition on torrent availability** - Fixed with 3s initial delay + exponential backoff retry (500ms, 1s, 2s)
**7. Error logging during duplicate check** - Removed console.error in getTorrent() during expected "not found" cases (duplicate checking)
**8. Prowlarr magnet link redirects** - Some indexers return HTTP URLs that redirect to magnet: links. Fixed by intercepting 3xx redirects before axios follows them, extracting the Location header, and routing to magnet flow if target is a magnet: link
**9. Category save path not updating** - When user changes `download_dir` setting, category keeps old path. Fixed by:
   - Checking existing categories before create/edit (avoid unnecessary 409 errors)
   - Invalidating service singleton when settings change (forces config reload)
   - Settings API calls `invalidateQBittorrentService()` after updating paths or credentials
**10. Remote seedbox path mismatch** - qBittorrent on remote machine reports different filesystem paths. Fixed by:
   - Remote path mapping feature with toggle in admin settings and setup wizard
   - PathMapper utility for prefix replacement transformation
   - Local path validation during test connection
   - Applied in download completion and import retry processors
**11. HTTPS SSL certificate errors** - Users with seedboxes using self-signed certificates or Let's Encrypt couldn't connect. Fixed by:
   - Optional SSL verification disable toggle in setup wizard and admin settings
   - Custom HTTPS agent with `rejectUnauthorized: false` when enabled
   - Enhanced error messages identifying SSL/TLS certificate issues with actionable guidance
   - Secure by default (SSL verification enabled), with clear security warnings when disabled
   - URL format: `https://qbt.domain.com:443/qbittorrent` fully supported
**12. CSRF protection HTTP 401 errors** - qBittorrent v4.1.0+ has CSRF protection enabled by default, causing authentication failures (HTTP 401) when Referer/Origin headers missing. Browsers work because they auto-send these headers. Fixed by:
   - Adding `Referer` and `Origin` headers to all login requests
   - Headers set to qBittorrent base URL (e.g., `https://seedbox.example.com:443/qbittorrent`)
   - Applied to both `login()` and `testConnectionWithCredentials()` methods
   - Works with all qBittorrent versions and configurations
   - Enhanced debug logging for troubleshooting authentication issues (enable with `LOG_LEVEL=debug`)
**13. Nginx/Apache reverse proxy HTTP Basic Auth** - Many seedboxes use nginx or Apache reverse proxy with HTTP Basic Authentication in front of qBittorrent. This causes HTTP 401 errors with `www-authenticate: Basic` header. Browsers handle this by prompting for credentials and sending `Authorization: Basic` header. Fixed by:
   - Adding HTTP Basic Auth to all axios requests using `auth` parameter
   - Same credentials used for both Basic Auth (nginx/Apache) and qBittorrent Web UI authentication
   - Applied to axios client instance and all standalone requests
   - Works transparently with or without reverse proxy
   - Compatible with popular seedbox providers (seedit4.me, etc.)
**14. Remote path mapping not applied when adding torrents** - When qBittorrent runs locally (e.g., Windows) and RMAB runs in Docker, savepath sent to qBittorrent was not translated. qBittorrent received `/downloads` (RMAB's path) but expected `F:\Docker\downloads\completed\books` (Windows path), causing "Invalid path" errors. Fixed by:
   - Added `PathMapper.reverseTransform()` for bidirectional path mapping (local → remote)
   - Applied in `qbittorrent.service.ts` when setting savepath for torrents
   - Preserves Windows backslashes when translating to Windows paths
   - Path mapping now works in both directions: outgoing (RMAB → qBit) and incoming (qBit → RMAB)
   - Service constructor accepts `PathMappingConfig` parameter
   - Singleton loads path mapping config from database

**15. Missing qBittorrent torrent states** - Monitor never detected completion for force-resumed torrents (`forcedDL`/`forcedUP`), causing infinite polling at 100%. Also missing metadata states (`metaDL`/`forcedMetaDL`), qBittorrent v5.x renamed states (`stoppedDL`/`stoppedUP`), and utility states (`checkingResumeData`/`moving`). Fixed by:
   - Adding all 8 missing states to `TorrentState` type union
   - Adding mappings to both `mapState()` (legacy) and `mapStateToDownloadStatus()` (unified interface)
   - `forcedUP` → `seeding`/`completed` enables monitor to trigger import
   - `stoppedDL` → `paused` ensures qBittorrent v5.x compatibility

**16. pausedUP/stoppedUP mapped as paused instead of completed** - qBittorrent (after ratio limits) transitions directly to `pausedUP`/`stoppedUP` without passing through `uploading`/`stalledUP`. The `*UP` suffix means the download phase is complete and the torrent is on the upload side. Both states were incorrectly mapped to `'paused'`, causing the monitor to re-schedule checks indefinitely instead of triggering file organization. Fixed by:
   - `pausedUP` → `seeding` (unified) / `completed` (legacy) — triggers completion in monitor
   - `stoppedUP` → `seeding` (unified) / `completed` (legacy) — same fix for qBittorrent v5.x
   - `pausedDL`/`stoppedDL` remain `paused` — download phase genuinely paused
- Key insight: any `*UP` state is post-download; any `*DL` state is pre-completion

**17. Prowlarr grab errors blamed on qBittorrent** - Source HTTP errors were collapsed into `Failed to add torrent to qBittorrent`, so a rate-limited indexer permanently failed the request. Fixed by:
- Forwarding Prowlarr source headers when fetching `.torrent` files (now scoped to Prowlarr download hops, see #18)
- Preserving the upstream HTTP status as a structured source-grab error
- Trying the remaining ranked releases on HTTP `429`/`5xx`
- Reporting the indexer, release, and upstream status instead of blaming a healthy qBittorrent instance
**18. Magnet at a later redirect hop (#298)** - Only the first `Location` was checked; later hops went through axios, which cannot follow `magnet:`. Fixed by the shared fetcher (`download-source.ts`): every hop checked, relative redirects resolved, Prowlarr key sent only to Prowlarr download hops (see [download-clients.md](./download-clients.md#source-fetch--prowlarr-key-scoping))
**19. Hybrid torrents and base32 magnets tracked under the wrong hash (#422)** - qBittorrent's ID for a hybrid is its truncated v2 hash; RMAB used v1 (5.2 adds reported failed, older versions never found) and kept base32 magnet hashes as base32. Fixed (`qbittorrent-ids.ts`): stored `downloadClientId` = qBittorrent's confirmed ID (5.2 receipt; after `Ok.` the v2 ID if listed, else v1); `torrentHash` = v1; every add checks the full list first (fail closed). Old rows (v1 of a hybrid, base32) resolve through the unfiltered lookup, no rewrite, and the ownership check (#423) decides on what they find. So deleting or retrying an old failed request now reaches the torrent it resolves to, with its files, when the ownership window owns it (24 h before the grab for v1.2.11 rows, 15 min before to 5 min after for older rows): RMAB's own, or, for a duplicate recorded on qBittorrent 4.4 (4.5-5.1: mismatched `btmh` only), a user's hybrid (see Critical Issues)
**20. Category save path ignored in Manual mode (#326)** - Adds sent the category but no `savepath` and no `autoTMM`, so with qBittorrent's default Torrent Management Mode set to Manual the torrent went to the global default folder and the import failed. Fixed: adds send `autoTMM=true` (no `savepath`, the "incomplete downloads" folder still applies); when `ensureCategory()` fails, `autoTMM=false` + `savepath` = resolved download path. Needs qBittorrent 4.1.5+ (Web API 2.2.0; 4.1.0 to 4.1.4 ignore `autoTMM`). Automatic mode: a post-import category or a later category path change can make qBittorrent move the files (its "When Torrent Category changed" / "When Category Save Path changed" settings)
**21. Finished download waited ~5 min in the incomplete folder (#520)** - When qBittorrent finished a torrent but never moved it from its incomplete folder to the save path (save path not writable from its side), the monitor checked 30 times (about 5 min) and then imported with a log line that didn't say why. Fixed: 30 s grace (5 re-checks), then a `warn` naming both paths and the save path to fix, then the import runs from the incomplete folder as before (see [Completion & Relocation Grace](#completion--relocation-grace))

## Tech Stack

- axios (HTTP + cookie mgmt)
- parse-torrent (bencode + hash extraction)
- form-data (multipart uploads)

## Related

- See [File Organization](./file-organization.md) for seeding support

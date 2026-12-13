# Background Job System

**Status:** ✅ Implemented

Manages background job queue using Bull (Redis-backed) for async tasks: searching indexers, monitoring downloads, organizing files, scanning Plex.

## Detailed Event Logging

- **JobEvent table:** Stores timestamped event logs for all job operations
- **JobLogger utility:** (`src/lib/utils/job-logger.ts`) provides structured logging
- **Levels:** info, warn, error
- **Context:** Processor name (e.g., OrganizeFiles, FileOrganizer, MonitorDownload)
- **Metadata:** Optional JSON data for structured details
- **UI:** Admin logs page shows detailed event logs, job results, and errors

## Queue System: Bull + Redis

- Redis-backed for persistence
- Retry: 3 attempts, exponential backoff (2s, 4s, 8s)
- Priority: High (10), Medium (5), Low (1)
- Concurrency: set per named processor and summed per queue by Bull, so not a per-type limit (see Concurrency Settings)
- Jobs survive app restarts
- Remove on complete: keep last 100
- Remove on fail: keep last 200
- MaxListeners: 20 on both Redis client and Bull queue (accommodates 12 job processors)
- Two queues: `audiobook-jobs` (every type) and `audiobook-organize` (audiobook and ebook imports, two at a time; see [Import Queue](#import-queue-629)). Both start from `JOB_DEFAULT_OPTIONS` (`src/lib/services/organize-queue.ts`)
- `addJob()`: `jobs` row → `queue.add` → write of the Bull ID to the row. A failure of that last write is rethrown unchanged but marked: `jobWasQueued(error)` (`src/lib/utils/job-queued-error.ts`) is true, the job runs. Only the approval start reads it (no rollback once queued, [request-approval.md](../../admin-features/request-approval.md)); every other caller sees the same error as before

## Import Queue (#629)

`src/lib/services/organize-queue.ts`. A batch of imports could take every fetch loop of `audiobook-jobs` at once; imports now run on a queue of their own.
- **Queue:** `audiobook-organize` (Bull default prefix, `bull:audiobook-organize:*`), one processor `organize_files` at `ORGANIZE_CONCURRENCY = 2`: at most two imports run, the rest wait (Bull priority, then age; a Bull retry re-enters at the back of its priority, and a job replayed after a stall runs ahead of waiting jobs). No repeatable job on it; lock/stall settings are Bull's defaults, as on the main queue
- **Add:** `addOrganizeJob` → `addImportJob`: the `jobs` row is inserted with `id` (code-made UUID) and `bullJobId: organize-<row id>`, then added with that `jobId`; no id write follows. Optional last argument `{ priority }`
- **Priority (Bull: lower runs first):** `DEFAULT_IMPORT_PRIORITY = 8` for a user's download (monitor/direct), manual import and Retry; the forwarder keeps the old job's own. `BACKGROUND_IMPORT_PRIORITY = 9` for bulk import and `retry_failed_imports`, so a user's finished download is taken before a waiting batch
- **Ids:** `organize-<row id>` (`isOrganizeBullJobId`). Bull counts ids per queue from 1, so plain ids would repeat numeric ids already in `jobs.bull_job_id`. `hasBullJob`/`retryJob`/`cancelJob` pick the queue by id (`queueFor`). Admin Logs "Bull Job ID" reads `organize-<uuid>`
- **Events:** the five handlers (`completed`, `failed` + stall-limit handler, `stalled` → `Job <id> stalled`, `active`, `error`) run on both queues
- **Legacy forwarder:** `audiobook-jobs` keeps one `organize_files` processor at 1, `forwardLegacyOrganizeJob`: re-points the row (`OR: [{ bullJobId: null }, { bullJobId: { not: newId } }]`, status `pending`), then adds it to the import queue as `organize-<row id>` (no row id: `organize-legacy-<old id>`, no row write) with its priority and remaining attempts; logs `Forwarded legacy organize_files job <old> to audiobook-organize as <new> (request <id>)`. If that add throws, the row (where it still reads `organize-<row id>`) gets its legacy `bullJobId` back before the error is rethrown, so the main queue's failed handler still finds it; only when this run's re-point changed it (`count === 1`): a row an earlier run already forwarded stays with that live import. Bull ignores an add whose id exists, so a rerun adds once. Covers jobs queued before the upgrade (waiting, delayed, or active and stall-rerun), skipped releases and scripts that add to the old queue. No sunset
- **No second import while one waits (`findQueuedImport`, service `hasQueuedImport(requestId)`):** reads the request's newest 5 `organize_files` rows, any row status (a row reads `failed` while Bull still retries it), and asks Bull: `organize-<row id>` on the import queue, plus a numeric 1.3.0 id on the main queue. A job found counts only when `name === 'organize_files'` and `data.requestId` is this request (Bull's numeric ids restart after a Redis reset); otherwise the next row is read. Queued = any state but `completed`/`failed`/gone (`stuck`, a read that raced a move, counts). **Fails closed:** a database, Redis or Bull error propagates, never "not queued"

| Door | Priority | Already queued | Check errors |
|---|---|---|---|
| `retry_failed_imports` (after the `lastImportAt` write) | 9 | skip, info `Import for request <id> is already queued or running, not queueing another` | skip, warn `Could not check whether an import for request <id> is already queued (<msg>), skipping it this run` |
| `PATCH /api/requests/:id {action:'retry'}`, `warn`/`awaiting_import` branch (after the access-request 409 and status check) | 8 | 409 `{ error: 'ImportQueued', message: 'An import for this request is already queued or running' }` | 503 `{ error: 'ImportCheckFailed' }` |
| Manual import, recycling an existing request (before its status reset) | 8 | 409 `{ error: 'An import for this request is already queued or running' }` | 503 `{ error: 'Could not check whether an import for this request is already queued; try again' }` |
| Bulk import, recycling an existing request (before its status reset) | 9 | item error `An import for this book is already queued or running` | item error `Could not check whether an import for this book is already queued; try again` |

Nothing is queued on any refusal; the retry job still moves `lastImportAt`. The Retry route has no app caller (the UI sends only `cancel`) and is not on the API-token allowlist: only a session-cookie client reaches it. Not checked: monitor/direct download (a duplicate needs a monitor stall rerun, as before) and the download paths that take `failed` (Retry search branch, retry-download, add/select torrent: their import is queued only when the new download finishes); the claim guard covers the sequential case.
- **One run per request (`runImportJob`):** two doors can both pass the check before either queues (Retry and the retry job, Retry and a manual import, a double click). The import queue's handler claims the request for its Bull job in an in-process map before its first await; a different job for that request starting while the claim is held logs `Import for request <id> is already running, not starting another` (info; warn `Import for request <id> is already running from <running path>, not starting another; this job's folder <path> was not imported` when its `downloadPath` differs from the running job's), writes nothing and returns success (job `completed`). Released in a `finally`; a stall replay of the same Bull job is not refused (stall handling unchanged)
- **Claim guard (audiobook only):** the `processing` claim also refuses `downloaded`/`available` (`notIn: ['cancelled','available','downloaded']`), logs `Request <id> is already imported (<status>), not importing again; post-import steps not repeated` and returns success (job `completed`, no retry). A cancelled or deleted request keeps `Request <id> is cancelled or deleted, not importing`. If the status read after a refused claim throws: warn `Request <id> was not claimed and its status could not be read (<msg>), not importing`, "not imported" success (the request is never marked failed). The ebook claim is unguarded (ebook organizes are queued for `downloaded` requests on purpose)
- **Rerun of an interrupted import (#679):** once its claim lands, the first run writes `importClaimed: true` into its own Bull job data (`job.update`, before any file is touched), and `importClaimed: false` right after the request is set `downloaded` (before the post-import steps); a failed write of either only warns. A kill, a stop that left the job active, a stall rerun and a Bull retry run that same job with its saved data, so `runImportJob` passes `claimedBefore` and the claim refuses only cancelled/deleted (log `Request <id> was claimed by an earlier run of this import that did not finish; importing again`): a startup scan that moved `processing` to `available` meanwhile no longer strands the import. A job without the mark (a second import, the scheduled retry's new job, any job before its first claim, including one queued by 1.3.0) keeps the completed-status test; so does a stall replay while the first copy still runs here (`copies` > 1), and any run after delivery. **Open:** an import RUNNING on 1.3.0 when the container was stopped for the upgrade is forwarded without the mark; if a library scan marks its request `available` before it runs again, it is refused `already imported` (source kept; import it again by hand)
- **Upgrade/downgrade:** a downgrade to 1.3.0 never opens `audiobook-organize`: imports queued there wait, untouched, until the next upgrade, which runs each once (the claim guard refuses one 1.3.0 imported meanwhile). While stranded: manual/bulk/Retry/direct-download requests stay `processing` (not cancellable); monitor-download ones stay `downloading` at 100% (do not cancel: a cancel can remove the download); `retry_failed_imports` ones stay `awaiting_import` and 1.3.0 imports them itself. On 1.3.0, delete then re-import is safe only for manual/bulk folder imports (delete removes an RMAB download's files). A revert has the same cost for every user: roll forward instead (raise `ORGANIZE_CONCURRENCY`)

## Job Types

1. **search_indexers** - Search Prowlarr for torrents
2. **monitor_download** - Poll progress (10s intervals)
3. **organize_files** - Move to media library, set status to 'downloaded'
4. **scan_plex** - Full scan of library, match all non-terminal requests (excludes: available, cancelled)
5. **plex_recently_added_check** - Lightweight polling of recently added items, match all non-terminal requests
6. **match_plex** - Fuzzy match to Plex item (deprecated - now handled by scan_plex)

## Download Grab Fallback

- Automatic audiobook search passes every above-threshold release to `download_torrent` in ranked order.
- HTTP `429` and `5xx` responses while fetching a `.torrent`/`.nzb` from Prowlarr are source-grab failures, not download-client failures.
- `download_torrent` immediately tries the next ranked release; the successful candidate is the only one written to download history.
- If every ranked grab is temporarily unavailable, the job remains retryable under Bull's exponential backoff. The global failed handler marks the request failed only after all job attempts are exhausted.
- Manual selections carry no alternates and retain their explicit-release behavior.
- The history row records `addedByRmab` (false when the torrent was already in the client: never removed; [download-clients.md](../../phase3/download-clients.md#torrent-ownership-423)). A Bull retry after an add that succeeded finds RMAB's own torrent and records `false` (kept, a known leak).

## Special Behaviors

**check_watched_lists:** scheduled run (no payload ASIN) checks every watched series and author; a targeted run (payload `userId` + `seriesAsin` or `authorAsin`, queued when a watch is added) runs only that series or author, never the user's other watched lists (#429). See [features/watched-lists.md](../../features/watched-lists.md).

**backfill_requester_tags:** queued only by the ABS settings PUT on a saved off → on change of `audiobookshelf.tag_requester`; attempts 1, at most one waiting or active (`addBackfillRequesterTagsJob`). Tags every eligible available request's ABS item; result counts in the job record. See [features/requester-tags.md](../../features/requester-tags.md).

**cleanup_seeded_torrents:** pages through every candidate, strict probe, ownership check before any remove; see [scheduler.md](scheduler.md).

**monitor_download:**
- 3s initial delay before first check (avoids race condition with qBittorrent processing)
- Retry logic: 3 attempts with exponential backoff (500ms, 1s, 2s) for getTorrent failures
- Transient error handling: "torrent not found" errors don't mark request as failed during retries
- Request stays in "downloading" status during all retry attempts
- Only marks request as "failed" after all Bull retries (3 attempts) exhausted
- 10s delay between checks (prevents excessive logging)
- Only logs progress at 5% intervals or first 5%
- Auto-reschedules until complete/failed
- **Client reports `failed`** (#332, `client-failure.ts`): automatic grab + release fault → block, request `searching`, next automatic search (`clientFailures` + 1, Bull `jobId` `next-release-<historyId>`), at most 3 grabs in a row; hand-picked/ebook grabs and not-the-release's-fault failures → `failed`; an older download never changes the request; a second run of the same failure (Bull rerun after a cut) changes nothing an earlier run did (`already_handled`), but queues the search when the earlier run was cut before it. Its "search already queued" check (`jobs` row or `hasBullJob()`) applies to automatic runs only. **Window left:** two runs at the same moment (stalled-lock rerun while the first still runs) both pass the check; Bull drops the second add, so the only effect is one extra "Trying another release" notification. Requester text carries a short reason, never the client's own text. Rule table: [release-blocklist.md](../../admin-features/release-blocklist.md#next-release-after-a-client-failure-332)
- Every re-queue (progress, save-path wait, connection back-off) carries `clientFailures` when set (`requeueMonitor`)
- qBittorrent finished but still outside its save path: 30 s grace (5 re-checks), then one `warn` and organize from the incomplete folder (#520, [qbittorrent.md](../../phase3/qbittorrent.md#completion--relocation-grace))
- **Cancelled/deleted requests** (`src/lib/utils/request-stop-guard.ts`):
  - Guarded writes are one conditional `updateMany` (`where: { id, deletedAt: null, status: { not: 'cancelled' } }`); 0 rows → leave the request alone. No request id → writes nothing (an unfiltered `updateMany` would hit every row)
  - Guarded sites:
    - `search_indexers`: `searching` claim (0 rows → no search), both `awaiting_search` writes (0 rows → not re-queued for the scheduled re-search jobs) and its `failed` write
    - `search_indexers` past searching (#591, optional `condition` on the same write: `notIn` / `onlyIn`): the `searching` claim and every write after the indexer queries (both `awaiting_search`, the next-release `failed`, the catch `failed`, and an empty write just before queuing its grab) also refuse `SEARCH_JOB_REFUSED_STATUSES` (`downloading`, `processing`, `downloaded`, `available`, `awaiting_approval`, `denied`). A queued retry/RSS search for such a request → success "Request is <status>, search skipped", no write, nothing queued. A pick, a pick awaiting approval, a denial or a cancel during the search keeps its status, with no re-queue, no `request_error` and no download queued. Any other status is written as before (Manual Search and Retry queue the job, then write `pending`; that reset can land after the claim). **Window left:** a pick between the pre-grab write and `download_torrent`'s own `downloading` write. Manual Search is not offered past searching (`SEARCHABLE_STATUSES`)
    - `download_torrent`: `downloading` claim (0 rows → nothing added to the client) and its permanent-error `failed` write
    - `monitor_download`: each poll first reads the request (cancelled, soft-deleted or missing → stop: no client call, no write, no re-queue); re-checked before queuing `organize_files`; client-failure branch (`searching` or `failed`) and PATH 3 `failed` writes (0 rows → no blocklist entry, no search, no `request_error`)
    - `organize_files`: audiobook and ebook `processing` claim (0 rows → not imported)
    - `job-queue.service.ts` `failed` handlers for `monitor_download` (history `failed` only when the request row was written) and `download_torrent`
    - `download_torrent`: after creating its row, a cancel that landed during the add runs the cancel's download step (no monitor job)
    - `start_direct_download`: `downloading`, `processing` and `failed` writes (0 rows → nothing downloaded / not imported)
    - `search_ebook` past searching (#601, same `SEARCH_JOB_REFUSED_STATUSES` condition as `search_indexers`): the `searching` claim, the no-result `awaiting_search` write, an empty write at the top of both download hand-offs (Anna's Archive, indexer) and the catch `failed`. A paced job for a request another search already moved on (RSS monitor, fetch-ebook, Manual Search) → success "Request is <status>, search skipped" (cancelled/deleted: "Request cancelled or deleted, search skipped"), nothing searched, no downloadHistory row, nothing queued. A download or cancel landing during the search keeps its status ("..., not re-queued"; with a result: "..., no download queued", no second downloadHistory row, no second download job; after a throw: no `failed` write). Every caller queues from `pending`, `failed`, `awaiting_search` or `awaiting_release`. **Window left:** as in `search_indexers`, between the hand-off write and the download job's own `downloading` write
  - Not guarded: the other status writes in the download, monitor and organize processors (e.g. organize `failed`/`warn`/`downloaded`)
  - Cancelling stops the download: RMAB's own partial download is removed, a finished one seeds first ([request-cancel.md](../../admin-features/request-cancel.md)); the monitor never writes over a row recorded `removed`

**search_indexers:**
- No torrents found → 'awaiting_search' status (not failed)
- Allows automatic retry via scheduled job
- Upstream release-date gate: 4 enqueue sites (`request-creator.service`, `retry-missing-torrents.processor`, `monitor-rss-feeds.processor`, `bookdate/swipe/route`) check `shouldSkipAutoSearch` against `indexer.skip_unreleased`; gated requests are created/kept in `awaiting_release` and `addSearchJob` is not called. Manual search bypasses the gate, and so does the next-release search after a client failure (`client-failure.ts`, #332: the book was already grabbed).
- Next-release search (`clientFailures` > 0) that finds nothing usable with every indexer search answered → `failed` "Download failed; no other release found: …" + one `request_error` (not `awaiting_search`). Every grab it queues carries `clientFailures` (`?? 0`). When it throws, or its grab (`download_torrent`) fails, on Bull's last attempt (`isLastAttempt`: the queue passes `attemptsMade` and `opts.attempts` to both processors) → one closing `request_error`.

**organize_files:**
- No audiobook files found → 'awaiting_import' status
- Tracks `import_attempts` (max 5 default)
- After max retries → 'warn' status for manual intervention
- Success → 'downloaded' status (green, waiting for Plex scan)
- Chapter merge progress (#216): saved on `request.progress` at most every 10 s while the merge's ffmpeg runs (0-99), back to 100 before any status write; app init resets `processing` rows below 100 after a restart. See [chapter-merging.md](../../features/chapter-merging.md#merge-progress-216)
- No longer triggers immediate match_plex job

**scan_plex:**
- Full library scan (Plex/Audiobookshelf) and populates plex_library table
- Checks all non-terminal request statuses for matches (excludes: available, cancelled)
- Fuzzy matches via ASIN/ISBN/title/author (70% threshold)
- Matched requests → 'available' status with plexGuid/absItemId linked
- Clears errorMessage and retry counters on match
- Use case: Manual library imports automatically complete stuck requests
- ABS: items without ASIN → ABS match → ASIN from the response stored before request matching (#287, [file-hash-matching.md](../../fixes/file-hash-matching.md#asin-read-back-287))
- Request matching (step 6) is `matchRequestsToLibrary` (`src/lib/services/library/match-requests.ts`), shared with the recently-added check; ABS: stores `plex_library.file_path`, and a `downloaded` request RMAB delivered links to the item holding its folder by path or files hash first (#284); requests go `available` by compare-and-set (one notification per request); then `followLibraryAsins` (ABS) sets `audiobooks.library_asin` from the linked item's current ASIN (#325a; the recently-added check only for books linked to the items it listed); stale removal and the orphan reset clear it with `abs_item_id`. ABS covers are cached as `<hash>-<ASIN>.<ext>` and fetched again under the new name when the item's ASIN changes (`library-cover.ts`)

**plex_recently_added_check:**
- Polls recently added items (top 10) every 5 minutes
- Matches all non-terminal request statuses against new library items
- Same matching logic as scan_plex (ASIN priority, fuzzy fallback)
- Clears error state and retry counters on match
- ABS: same match + ASIN read-back as scan_plex (shared `matchItemsWithoutAsin`), same request matching and #284 link (shared `matchRequestsToLibrary`)

## Job Payloads

All payloads now include `jobId` (database job ID) automatically added by the job queue service.

```typescript
// search_indexers
{jobId: string, requestId: string, audiobook: {id, title, author, asin?}, clientFailures?: number}

// download_torrent (clientFailures: automatic grabs only, #332)
{jobId: string, requestId: string, audiobook: {id, title, author}, torrent, alternateTorrents?, clientFailures?: number}

// monitor_download (clientFailures absent = hand-picked)
{jobId: string, requestId: string, downloadHistoryId: string, downloadClientId: string, downloadClient: DownloadClientType, lastProgress?, stallCount?, pathWaitCount?, connectionFailureCount?, clientFailures?: number}

// organize_files
{jobId: string, requestId: string, audiobookId: string, downloadPath: string, targetPath: string}

// scan_plex
{jobId: string, libraryId: string, partial?: boolean, path?: string}

// match_plex
{jobId: string, requestId: string, audiobookId: string, title: string, author: string}
```

## Using JobLogger in Processors

```typescript
import { createJobLogger } from '../utils/job-logger';

export async function processOrganizeFiles(payload: OrganizeFilesPayload) {
  const { jobId, requestId, audiobookId } = payload;

  // Create logger
  const logger = jobId ? createJobLogger(jobId, 'OrganizeFiles') : null;

  // Log events
  await logger?.info('Processing request');
  await logger?.warn('Warning message', { metadata: 'optional' });
  await logger?.error('Error occurred');

  // Pass to utilities
  const organizer = getFileOrganizer();
  await organizer.organize(path, metadata,
    logger ? { jobId, context: 'FileOrganizer' } : undefined
  );
}
```

## Scheduled Job Tracking

**Timer-triggered scheduled jobs** automatically:
- Create Job records in database (via `ensureJobRecord()`)
- Update `lastRun` timestamp in `scheduled_jobs` table
- Generate JobEvent logs with full context
- Display in system logs page

**Manual-triggered jobs** (via "Trigger Now" button):
- Go through `triggerJobNow()` → job queue methods → `addJob()`
- Update `lastRun` timestamp in scheduler service
- Create Job records with full tracking

## Event Handling

- **Events → row status** (`updateJobInDatabase`, `job-queue.service.ts`): `active` → `active` (+`startedAt`); `completed` → `completed` (+`result`, `completedAt`); `failed` → `failed` (+`errorMessage`, `stackTrace`, `completedAt`); `stalled` → `stuck`
- **Row match** (`jobRowWhere`, `src/lib/services/job-row-writes.ts`): `updateMany` where `bullJobId = job.id`, OR `id = job.data.jobId AND bullJobId IS NULL` (the row before `addJob` has written its Bull id, #669). No `jobId` in the data (timer jobs) → Bull id only. A row holding another Bull id (forwarded import) is not touched
- **Order** (`OrderedJobRowWrites`, keyed by Bull id): one job's writes are applied one after another in event order; a rejected write does not stop the next; the key is dropped once its last write settles. A hung write holds back that job's later writes
- **Guard:** `active`/`stuck` writes add `status != 'completed'`, so they never overwrite `completed`; `failed` → `active` (Bull retry) still allowed
- Every jobs-table write from these handlers goes through `JobActivityTracker.trackWrite` so the shutdown can flush them
- `active` (local event) also gets the handler's promise: `JobActivityTracker.trackActive` counts the job as running in this process until it settles (`src/lib/services/job-activity-tracker.ts`)
- A `failed` event with a null job (removed before the stall check read it) is ignored

## Shutdown and Cut Jobs

- **Stop:** the app shutdown coordinator (see [unified.md](../../deployment/unified.md#shutdown-sequence)) uses `getJobQueueService().shutdownTarget()` (peeked, never created; `createQueueShutdownTarget([main, organize], ...)`: each step runs on both queues at once, and running jobs of both are counted): local pause without waiting → `whenCurrentJobsFinished` until 3.5 s → `close()` only when nothing runs → flush job-row writes → the service's own Redis client disconnects. Jobs still running are logged `left for retry on next start` and rerun from the start after the restart; with jobs left the queue is not closed and Bull's Redis connections end with the process
- **Stopping flag** (`src/lib/utils/process-stopping.ts`, on globalThis): a `JobQueueService` constructed after the signal starts no processors
- **Bull defaults** (no `settings` passed): lockDuration 30 s, stalledInterval 30 s, **maxStalledCount 1**. A job left active by a dead process returns to `wait` 30-60 s after the next start (`stalled` event, row `stuck`) and reruns with `attemptsMade` unchanged. A **second** cut fails it with `job stalled more than allowable limit`, ignoring attempts/backoff
- **Stall-limit failure** (`src/lib/services/job-stall-failure.ts`, only that error, job and `requestId` present, one conditional `updateMany`):
  - `organize_files`, client download, request `processing` → `awaiting_import` (+1 `importAttempts`, `lastImportAt`; `warn` at `maxImportRetries`); `retry_failed_imports` picks it up
  - `organize_files`, manual/bulk import (`!downloadHistoryId && typeof cleanupSource === 'boolean'`), request `processing` → `failed`, "Import from <path> was interrupted when the app stopped. Run the import again."
  - `start_direct_download`, job's `downloadHistoryId` = request's latest `selected` download, request `downloading` → `failed` + that download history row `failed` (never over a row recorded `removed`, same rule as `monitor_download`)
  - Skipped while an `organize_files`/`start_direct_download` job for the same request still runs in this process (event loop blocked past the lock)
- **Not handled:** an audiobook import killed (SIGKILL/crash; a clean stop drains first) after its request reached `downloaded` (its mark already cleared) is refused `already imported` by the claim guard when it reruns, and the post-import steps are not repeated: that book's post-import category, library scan and source cleanup are skipped (source kept; the next scheduled scan finds the book). Killed before `downloaded`, the rerun imports whatever the status became (#679); a failed import keeps its mark, so its Bull retry (2 s, then 4 s later) imports even if another import delivered the request inside that gap, as 1.3.0 did; an ebook import cut after `downloaded` still reruns (its claim has no completed-status test and no mark) and can report a failure for an imported book; a cut chapter merge leaves its `merge-*` folder in `/tmp/readmeabook` (partial merged file, lists; in the container layer): the rerun merges in a new folder, and the cut one is removed when a later merge starts once it and everything in it are over 24 h old; a tagged copy (`.rmab-tag-*.tmp`) left by a killed process stays beside the source until the download folder is removed (a rerun does not remove it; a run that throws removes its own); `.rmab-partial-*` when a job never reruns. See [file-organization.md](../../phase3/file-organization.md#temp-names-per-run-629)

## Concurrency Settings

- **Registered with 2:** search_indexers, download_torrent, monitor_download, send_notification, search_ebook, start_direct_download, monitor_direct_download; on `audiobook-organize`, organize_files (its only processor, so a real cap of two imports)
- **Registered with 1:** organize_files on `audiobook-jobs` (the legacy forwarder), scan_plex, plex_library_scan, plex_recently_added_check, monitor_rss_feeds, audible_refresh, retry_missing_torrents, retry_failed_imports, find_missing_ebooks, cleanup_seeded_torrents, sync_reading_shelves, check_watched_lists, backfill_requester_tags
- **Not a per-type limit:** Bull 4.16.5 sums the concurrency of every named processor on the queue and any free worker takes any job type, so two jobs of one type can overlap (e.g. two scans; ASIN writes are idempotent per `plexGuid`). The import cap is the one real per-type limit, because imports have a queue of their own
- **Paced sweep (#601):** `retry_missing_torrents` queues its searches with a Bull `delay` (`addSearchJob(..., { delay })`, `addSearchEbookJob(..., format, { delay })`): `floor(n / 2) × 60 s` for the nth search it queues, audiobook and ebook on one schedule, so at most 2 start a minute (50 over ~25 min). Every other caller adds no delay. A delayed job's `jobs` row stays `pending` until it starts; a cancel, delete or another search's download meanwhile makes it skip at its `searching` claim

## Fixed Issues ✅
- **Audiobookshelf API timeout:** `absRequest` (`src/lib/services/audiobookshelf/api.ts`) bounds every call, headers and body, by `timeoutMs` or `ABS_DEFAULT_TIMEOUT_MS` (300 s, the old Node headers limit); a server that stalled the body after its headers hung the job.

- ✅ Monitor job logging excessively (~500x/s) → 10s delay
- ✅ No retry for missing torrents → 'awaiting_search' status
- ✅ No retry for failed imports → 'awaiting_import' + max retries
- ✅ MaxListenersExceededWarning → increased maxListeners to 20 on both Redis client and Bull queue
- ✅ Race condition causing "error" status on new downloads → 3s initial delay + retry with exponential backoff
- ✅ Transient failures marking requests as "failed" prematurely → Distinguish transient vs permanent errors, only mark failed after all retries exhausted
- ✅ Plex search error (400) immediately after file organization → Changed workflow: organize_files sets 'downloaded' status, scan_plex job handles matching during scheduled scans
- ✅ System logs page incomplete and missing detailed events → Added JobEvent table, JobLogger utility, comprehensive event logging with timestamps and metadata
- ✅ Scheduled jobs triggered by timer not appearing in system logs → Added ensureJobRecord() to create Job records for timer-triggered scheduled jobs
- ✅ Scheduled jobs triggered by timer not updating lastRun timestamp → ensureJobRecord() now updates lastRun for timer-triggered jobs
- ✅ Container stop cut running jobs at once and a job cut twice left its request `processing`/`downloading` forever (#540) → shutdown drain + stall-limit failure handler (see [Shutdown and Cut Jobs](#shutdown-and-cut-jobs))
- ✅ A batch of imports took every worker of the main queue, so searches, notifications and other jobs waited behind hours of merges (#629a) → imports on `audiobook-organize`, two at a time; no second import of a request while one is queued or running; the audiobook claim refuses an already-imported request (see [Import Queue](#import-queue-629))
- ✅ A job that finished before `addJob` wrote its Bull id to its row left that row `pending` for ever (#669) → lifecycle writes match `bullJobId` or, while the row has no Bull id yet, its own id from the job data (`jobId`); one job's writes run in event order and `active`/`stuck` never move a row back from `completed` (`src/lib/services/job-row-writes.ts`)

## API Endpoints

**GET /api/admin/job-status/:id**
- Get execution status of a specific job by database job ID
- Returns: job status (pending, active, completed, failed, stuck)
- Used by setup wizard to poll job completion
- Requires admin auth

## Tech Stack

- Bull (npm)
- Redis (ioredis)
- PostgreSQL (jobs table for history)

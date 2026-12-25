# Series Pack Download & Auto-Split

**Status:** ✅ Implemented (v1 — interactive pack search + auto-split)

## Overview
Downloads an entire audiobook series (or selected missing books) from a single torrent/NZB pack, monitors it once while syncing progress across linked child `Request` rows, and splits it into per-book `organize_files` jobs.

## Pipeline
```
Series Detail Page → POST /api/series/[asin]/search-packs → POST /api/series/[asin]/download-pack
→ download_series_pack → monitor_series_pack → split_series_pack → N × organize_files
```

## Key Details
- **Permissions:** Uses existing `interactive_search_access` (`denyWithoutInteractiveSearchAccess`).
- **Per-book model:** Each book stays a standard `Audiobook` + `Request` + `DownloadHistory` row (keeps Plex/ABS matching, requester tags, Discord cards, and `shared-torrent.ts` holds intact).
- **Approval:** When auto-approve is off, `SeriesDownload` and child requests start in `awaiting_approval` and queue a single summary `request_pending_approval` notification for the pack. Approving any child request atomically approves all remaining `awaiting_approval` siblings (re-validating `selectedTorrent` via `guardTorrentSelection`, rolling back on enqueue failure, syncing sibling Discord cards) and queues `download_series_pack` once. Denying, cancelling, or deleting all active children marks `SeriesDownload` `cancelled` (`series-download-lifecycle.ts`).
- **Permanent failure safety net:** `JobQueueService` `queue.on('failed')` marks `SeriesDownload` and still-active children `failed` if `download_series_pack`, `monitor_series_pack`, or `split_series_pack` exhausts retries (`markSeriesDownloadFailed`).
- **Concurrent guard:** `POST /api/series/[asin]/download-pack` validates `seriesAsin` and checks inside the creation transaction, returning `409 Conflict` if an active `SeriesDownload` (`pending | awaiting_approval | downloading | splitting`) already exists for `seriesAsin`.
- **Pack splitting (`split_series_pack`):**
  - Reuses Bulk Import `discoverAudiobooks` + `foldDiscFolders`; adds flat-folder splitting for standalone `.m4b` files even when they share a series `Album` tag (never splits `.mp3` chapters or `Part N`/`Disc N` single books), unextracted `.zip`/`.rar`/`.7z` detection, and single-omnibus guard.
  - Matches discovered groups 1:1 against `SeriesDownload.allSeriesBooks` (direct ASIN, title similarity, unique series position for UK/US variants, skipping already-owned books cleanly).
  - Persists per-book `selectedFiles` on `DownloadHistory.selected_files` so `retry_failed_imports` never imports the entire pack into one book's folder. `FileOrganizer` scopes `cover.jpg` selection to the `selectedFiles` subfolder(s).
  - Missing books queue individual `search_indexers` when `fallbackToSingle: true`, else `awaiting_search`; ambiguous packs with unmatched folders pause missing books in `awaiting_import`.
- **Cleanup & category safety:** Fanned-out `organize_files` jobs pass `cleanupSource: false`. `organize-files.processor.ts` defers `applyPostImportCategory` and `cleanupDownloadAfterOrganize` until all sibling requests in the same `SeriesDownload` leave `pending`/`downloading`/`processing`/`awaiting_import`/`failed`, and passes `packCleanupVerified` for the final sibling of a completed pack with no unmatched folders.
- **UI:** `SeriesPackModal` on `/series/[asin]` auto-loads remaining pages up to 50 books, sorts them numerically ascending by `seriesPart` with unnumbered `Extra` titles at the bottom (`sortSeriesBooks` in `src/lib/utils/series-part.ts`), pre-checks missing books, and lets users search/pick a pack release.

## Database Schema
- **`series_downloads` (`SeriesDownload`):** `id`, `user_id`, `series_asin`, `series_title`, `author`, `status` (`pending | awaiting_approval | downloading | splitting | completed | partial | failed | cancelled`), `progress`, `selected_torrent`, `all_series_books`, `download_client`, `download_client_id`, `torrent_hash`, `nzb_id`, `download_path`, `added_by_rmab`, `split_summary`, `error_message`, `fallback_to_single`, `created_at`, `updated_at`, `completed_at`.
- **`requests.series_download_id`:** Nullable FK to `series_downloads.id` (`ON DELETE SET NULL`).
- **`download_history.selected_files`:** Nullable `JSONB` string array of relative paths for the book's pack slice.

## API Endpoints
| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/series/[asin]/search-packs` | Auth + `interactive_search_access` | Search Prowlarr/Newznab for pack releases, ranked by `rankSeriesPacks`, API keys stripped |
| `POST /api/series/[asin]/download-pack` | Auth + `interactive_search_access` | Validate torrent, create `SeriesDownload` + child requests, queue `download_series_pack` (or await approval) |
| `GET /api/series-downloads/[id]` | Owner or admin | Return pack status, progress, `splitSummary`, and child request statuses |

## Files
- **Utils:** `src/lib/utils/series-pack-ranking.ts`, `src/lib/utils/series-pack-scanner.ts`, `src/lib/utils/series-pack-matcher.ts`
- **Services:** `src/lib/services/series-download-lifecycle.ts`, `src/lib/services/request-approval.service.ts`, `src/lib/services/job-queue.service.ts`
- **Processors:** `src/lib/processors/download-series-pack.processor.ts`, `src/lib/processors/monitor-series-pack.processor.ts`, `src/lib/processors/split-series-pack.processor.ts`
- **API:** `src/app/api/series/[asin]/search-packs/route.ts`, `src/app/api/series/[asin]/download-pack/route.ts`, `src/app/api/series-downloads/[id]/route.ts`
- **UI:** `src/components/series/SeriesPackModal.tsx`, `src/components/series/series-pack/SeriesPackBookStep.tsx`, `src/components/series/series-pack/SeriesPackSearchStep.tsx`, `src/components/series/SeriesDetailCard.tsx`, `src/app/series/[asin]/page.tsx`
- **E2E:** `e2e/fixtures/manifest.json` (`series-pack`, `series-pack-partial`), `e2e/scenarios/series-pack.json`, `e2e/specs/series-pack.spec.ts`

## Related
- [Bulk Import](bulk-import.md) — Shared folder scanner (`discoverAudiobooks`)
- [File Organization](../phase3/file-organization.md) — `organize_files` & `selectedFiles`
- [Request Deletion](../admin-features/request-deletion.md#shared-torrent-holds) — Shared torrent holds (`shared-torrent.ts`)
- [Request Approval](../admin-features/request-approval.md) — Atomic approval service

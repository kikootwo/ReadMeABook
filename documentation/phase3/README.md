# Phase 3: Automation Engine

**Status:** ⏳ In Development

Multi-stage pipeline transforming requests into downloaded, organized media in Plex.

## Pipeline

```
Request → search_indexers → rank_results → download_torrent
→ monitor_download → process_audiobook → update_plex
```

## Job Types

1. **search_indexers** - Search Prowlarr for torrents
2. **rank_results** - Apply ranking algorithm, select best
3. **download_torrent** - Add to download client (qBittorrent/Transmission/SABnzbd)
4. **monitor_download** - Poll progress (10s intervals); stops polling a cancelled/deleted request. Search, download, monitor and import skip a cancelled request at their guarded writes (list: [jobs.md](../backend/services/jobs.md)); the download stays in the client
5. **process_audiobook** - Organize files to media directory (`organize_files` on its own queue, two at a time; the audiobook claim refuses a request already `downloaded`/`available` unless this same job claimed it on an earlier run that did not finish (#679), no second import is queued while one waits: [jobs.md](../backend/services/jobs.md#import-queue-629))
6. **update_plex** - Trigger scan, fuzzy match

Automatic searches keep the ranked candidate list. If Prowlarr returns HTTP `429` or `5xx` while grabbing the selected release, `download_torrent` attributes the error to the indexer/source and falls through to the next release. When all candidates have temporary grab failures, Bull retries the job with backoff.

## Integration Points

**Indexers:** Prowlarr (primary), Jackett (fallback)
**Download Clients:** qBittorrent or Transmission (torrent), SABnzbd (usenet) — [details](./download-clients.md)
**Media Server:** Plex (scan + match)

## Job Queue (Bull)

- Redis-backed for persistence
- Retry: 3 attempts, exponential backoff (2s, 4s, 8s)
- Priorities: High (10), Medium (5), Low (1)
- Concurrency: 3 concurrent per type
- Jobs survive app restarts

## Config Keys

**Prowlarr:** `indexer.type=prowlarr`, `indexer.prowlarr_url`, `indexer.prowlarr_api_key`
**qBittorrent:** `download_client.type=qbittorrent`, `download_client.qbittorrent_url/username/password`
**Paths:** `paths.download_dir`, `paths.media_dir`

## Related Docs

- [Prowlarr](./prowlarr.md)
- [Newznab server](./newznab.md)
- [Download Clients](./download-clients.md) - Multi-client management, protocol routing
- [qBittorrent](./qbittorrent.md)
- [SABnzbd](./sabnzbd.md)
- [Ranking Algorithm](./ranking-algorithm.md)
- [File Organization](./file-organization.md)
- [Plex Integration](../integrations/plex.md)

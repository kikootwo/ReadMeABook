# Settings Pages

**Status:** ✅ Implemented | ♻️ Refactored (Jan 2026)

Single tabbed interface for admins to view/modify system configuration post-setup with mandatory validation before saving.

## Architecture (Refactored Jan 2026)

**Original:** Monolithic 2,971-line component
**Current:** Modular architecture with 89% code reduction (2,971 → 325 lines)

**Structure:**
```
src/app/admin/settings/
├── page.tsx                      # Shell component (325 lines)
├── lib/
│   ├── types.ts                  # Shared TypeScript interfaces
│   └── helpers.ts                # Business logic (206 lines)
├── hooks/
│   ├── useSettings.ts            # Global settings hook
│   └── useSettingsTabUrlState.ts # Active tab <-> ?tab=
└── tabs/                         # Feature modules
    ├── LibraryTab/               # Plex/Audiobookshelf config
    │   ├── LibraryTab.tsx
    │   ├── useLibrarySettings.ts
    │   ├── PlexSection.tsx
    │   ├── AudiobookshelfSection.tsx
    │   └── index.ts
    ├── AuthTab/                  # Authentication (OIDC + Manual)
    │   ├── AuthTab.tsx
    │   ├── useAuthSettings.ts
    │   ├── OIDCSection.tsx
    │   ├── RegistrationSection.tsx
    │   ├── PendingUsersTable.tsx
    │   └── index.ts
    ├── IndexersTab/              # Prowlarr/indexers
    │   ├── IndexersTab.tsx
    │   ├── useIndexersSettings.ts
    │   └── index.ts
    ├── DownloadTab/              # qBittorrent/Transmission/SABnzbd
    │   ├── DownloadTab.tsx
    │   ├── useDownloadSettings.ts
    │   └── index.ts
    ├── PathsTab/                 # Directory paths
    │   ├── PathsTab.tsx
    │   ├── usePathsSettings.ts
    │   └── index.ts
    ├── EbookTab/                 # E-book sidecar
    │   ├── EbookTab.tsx
    │   ├── useEbookSettings.ts
    │   └── index.ts
    └── BookDateTab/              # AI recommendations
        ├── BookDateTab.tsx
        ├── useBookDateSettings.ts
        └── index.ts
```

**Benefits:**
- Single Responsibility: Each tab manages its own state/logic
- Testability: Individual tabs can be unit tested
- Maintainability: Changes to one feature don't affect others
- Performance: Lazy loading possible (future optimization)
- Reusability: Custom hooks can be used elsewhere
- Code Quality: Follows React best practices

## Sections

1. **Plex** - URL, token (masked), library ID, Audible region, filesystem scan trigger toggle
2. **Audiobookshelf** - URL, API token (masked), library ID, Audible region, filesystem scan trigger toggle, requester tags toggle (`audiobookshelf.tag_requester`, `RequesterTagOption.tsx`; amber box of names that share, lack or overlap a tag while ticked; [requester-tags.md](features/requester-tags.md)), Explicit mark switch (`audiobookshelf.explicit_mark_enabled`, off by default, `ExplicitMarkOption.tsx`, field `explicitMarkEnabled`; [explicit-flag.md](features/explicit-flag.md))
3. **Prowlarr** - URL, API key (masked), indexer selection with priority, seeding time, RSS monitoring toggle, **audiobook/ebook categories per indexer**
4. **Download Client** - Type (qBittorrent, Transmission, SABnzbd), URL, credentials (masked), custom download path (per-client relative sub-path with live preview)
5. **Paths** - Download + media directories, audiobook organization template, metadata tagging toggle, chapter merging toggle, Plex format coercion toggle. Audiobookshelf mode: the tagging toggle is replaced by the Library files section (`LibraryFilesSection.tsx`: File placement + Metadata radios, chapter merge moved in; guards both ways, stored conflict blocks Save via `pathsPlacementConflict()`) → [features/library-placement.md](features/library-placement.md)
6. **E-book Sidecar** - Multi-source ebook downloads (Anna's Archive + Indexer Search), preferred format
7. **BookDate** - AI provider, API key (encrypted), model selection, library scope, custom prompt, swipe history
8. **Notifications** - Multiple backends (Discord, Pushover), event subscriptions, test functionality
9. **Discord** (#231, `tabs/DiscordTab/`, saves itself) - Discord bot: enable switch, bot token (masked, encrypted), server / request channel / admin role / requester role (who may `/request`; empty = every linked user, admins always) / admin channel IDs (inline error unless 15-20 digits; no admin channel = no approval message, admins approve on the web), Request cards select (requester's DMs default / request channel / both; `requestCardMode`), status pill (`GET /api/admin/settings/discord` `status`), Test (`POST test-discord`: bot name, servers, names for the IDs, invite link), Save (`PUT`). Load = one GET to RMAB, never a Discord call (enabled or not); a failed load shows an error + Retry and no form; after an enabling Save the status is re-read up to 5 × 1 s → [integrations/discord-bot.md](integrations/discord-bot.md)
10. **API** (`tabs/ApiTab/`, saves itself) - API tokens for every user; "Allow API tokens to approve requests" switch (`TokenApprovalSetting.tsx`, setting `api_tokens.allow_request_approval`, off by default, saves on toggle via `PATCH /api/admin/settings/api-tokens`); "Can approve requests" on the admin's own token → [backend/services/api-tokens.md](backend/services/api-tokens.md#request-approval-opt-in-approve-only)

**Active tab:** in the address, `/admin/settings?tab=<id>`: `library` (default, no param), `auth` (Audiobookshelf mode only), `prowlarr`, `download`, `paths`, `ebook`, `bookdate`, `notifications`, `discord`, `api`. A click pushes a history entry (`window.history.pushState`, synced by Next.js, no server round trip), so reload, back/forward and links keep the tab; an unknown tab or one `getTabs(backendMode)` doesn't offer shows `library` and the URL is left alone (`hooks/useSettingsTabUrlState.ts`).

## E-book Sidecar

**Purpose:** Configure ebook download sources and preferences to accompany audiobook downloads.

**Tab Structure (3 sections):**

1. **Anna's Archive Section**
   - Enable toggle for Anna's Archive downloads
   - Base URL (default: `https://annas-archive.gl`)
   - FlareSolverr URL (optional, for Cloudflare bypass)

2. **Indexer Search Section**
   - Enable toggle for indexer-based ebook search via Prowlarr
   - Hint directing users to Indexers tab for category configuration

3. **General Settings Section** (visible when any source enabled)
   - Preferred format: EPUB (recommended), PDF, MOBI, AZW3, Any
   - Auto-grab toggle: Automatically create ebook requests after audiobook downloads
   - Kindle fix toggle: Apply compatibility fixes to EPUB files (only visible when EPUB format selected)

**Configuration Keys:**
| Key | Default | Description |
|-----|---------|-------------|
| `ebook_annas_archive_enabled` | `false` | Enable Anna's Archive |
| `ebook_indexer_search_enabled` | `false` | Enable Indexer Search via Prowlarr |
| `ebook_sidecar_preferred_format` | `epub` | Preferred format |
| `ebook_auto_grab_enabled` | `true` | Auto-create ebook requests after audiobook downloads |
| `ebook_kindle_fix_enabled` | `false` | Apply Kindle compatibility fixes to EPUB files |
| `ebook_sidecar_base_url` | `https://annas-archive.gl` | Anna's Archive mirror |
| `ebook_sidecar_flaresolverr_url` | `` | FlareSolverr URL |

**Behavior:**
- If Anna's Archive enabled → Searches Anna's Archive first
- If Indexer Search enabled → Falls back to indexer search if Anna's Archive fails/disabled
- If both disabled → Ebook downloads completely off
- If auto-grab disabled → Manual "Fetch Ebook" button only (admin buttons still work)
- If Kindle fix enabled (and EPUB format) → Applies compatibility fixes during organization

## Indexer Categories (Tabbed)

**Purpose:** Configure separate category sets for audiobook and ebook searches per indexer.

**UI:** Edit Indexer modal has Categories section with two tabs:
- **AudioBook tab** - Categories for audiobook searches (default: `[3030]`)
- **EBook tab** - Categories for ebook searches (default: `[7020]`)

**Storage:** `prowlarr_indexers` JSON config stores:
```json
{
  "id": 1,
  "name": "MyIndexer",
  "audiobookCategories": [3030],
  "ebookCategories": [7020],
  ...
}
```

## Auto-Search Behavior (Indexers tab)

**Purpose:** Control how ReadMeABook performs automatic indexer searches. Lives on the Indexers tab between the Prowlarr connection block and the IndexerManagement list.

**Toggle:** Skip unreleased books in automatic searches
- When ON: auto-search skips books whose release date is in the future. Those requests automatically start searching once the book is released. Manual searches are unaffected.
- When OFF: auto-search proceeds regardless of release date.

**Configuration Key:**
| Key | Default | Category | Description |
|-----|---------|----------|-------------|
| `indexer.release_language` | Off | `indexer` | [Audiobook release language options](phase3/release-language.md) and interactive hints |
| `indexer.skip_unreleased` | `true` (ON) | `indexer` | Skip auto-searches for books with future release dates |

**Read contract (consumed by background workers):**
- `value !== 'false'` → ON (skip enabled). Missing key OR any non-`'false'` value → ON.
- Only the exact string `'false'` disables the toggle. Workers MUST match this.

**API:** Persisted via `PUT /api/admin/settings/indexer-options`. Saved alongside Prowlarr connection + indexer config when the Indexers tab Save button is clicked.

## Audible Region

**Purpose:** Configure which Audible region to use for metadata and search to ensure accurate ASIN matching with your metadata engine.

**Configuration:**
- Key: `audible.region` (string, default: 'us')
- Supported regions: any key of `AUDIBLE_REGIONS` (see [integrations/audible.md](integrations/audible.md#region-configuration))
- UI: Dropdown selector in Library tab (both Plex and Audiobookshelf settings), built from `AUDIBLE_REGIONS`; non-English regions show ` *` + amber warning
- No validation required (immediate save)
- **Language filter:** checkbox `Only show books in {Language}` under the region (`audible.language_filter`, off by default), saved with the region ([audible-language-filter.md](integrations/audible-language-filter.md))

**Why It Matters:**
- Each Audible region uses different ASINs for the same audiobook
- Users must match their RMAB region to their Plex/Audiobookshelf metadata engine region
- Mismatched regions cause poor search results and failed metadata matching

**Changing region on an existing library:**
- Can re-request and re-download books already in the library: their ASINs differ in the new marketplace, so watched-list auto-requests treat them as missing (issue #256, not fixed)
- Home-page category sections hold the old region's category IDs; users must remove them and pick categories again after the change

**Help Text:**
"Select the Audible region that matches your metadata engine (Audnexus/Audible Agent) configuration in [Plex/Audiobookshelf]. This ensures accurate book matching and metadata."
- Plex only (Library tab and setup wizard backend step): the parenthesis reads "(Audnexus)", and the text appends: "Your Plex audiobook library must use the Audnexus agent: ReadMeABook matches books by the Audible ID it adds." (#298, see [integrations/plex.md](integrations/plex.md))

**Implementation:**
- Affects all Audible API calls (base URL changes per region)
- Affects all Audnexus API calls (region parameter added)
- Changes apply immediately on next API call (no restart required)
- **Automatic refresh**: Changing region automatically triggers `audible_refresh` job to fetch popular/new releases for the new region
- **Cache management**: ConfigService cache and AudibleService initialization are cleared when region changes
- **Smart re-initialization**: Service automatically detects region changes and re-initializes before each request
- See: `documentation/integrations/audible.md` for technical details

## Audiobook Organization Template

**Purpose:** Customize how audiobooks are organized within the media directory using variable-based templates.

**Configuration:**
- Key: `audiobook_path_template` (string, default: `{author}/{title} {asin}`)
- Variables: `{author}`, `{primaryAuthor}`, `{title}`, `{narrator}`, `{asin}`, `{year}`, `{series}`, `{seriesPart}`
- `{primaryAuthor}`: first author of `{author}` (split on `,` `;` `&`; see [file-organization.md](phase3/file-organization.md#target-structure))
- `{seriesPart:00}` / `:000` / `:0000`: series part padded to 2, 3 or 4 digits (`1` → `01`, `1-3` → `01-03`); other shapes unchanged
- Optional variables removed if not available
- Template validated on test, shows preview examples

**UI (PathsTab):**
- Text input with monospace font
- Placeholder: `{author}/{title} {asin}`
- Variable reference panel showing all available variables
- Template validation on "Test Paths" with success/error feedback
- Preview examples showing 2-3 sample paths with actual data

**Validation:**
- Cannot be empty; must be a relative path (no leading `/`, `\`, `C:`)
- Every `{...}` must be a supported variable or a conditional block holding one
- Only `seriesPart` takes a format, and only `00`, `000` or `0000`; any other `{name:format}` gives `Unsupported format`
- `< > : " | ? *` outside variables are rejected; use `/`, not `\`
- Invalid templates show an error message in the Paths tab (saving is not blocked)
- Valid templates show preview paths

**Examples:**
- `{author}/{title} {asin}` → `Douglas Adams/The Hitchhiker's Guide to the Galaxy B0009JKV9W/`
- `{author}/{title} ({year})` → `Douglas Adams/The Hitchhiker's Guide to the Galaxy (2005)/`
- `{author}/{narrator}/{title}` → `Douglas Adams/Stephen Fry/The Hitchhiker's Guide to the Galaxy/`
- `{primaryAuthor}/{title}` with author `Douglas Preston, Lincoln Child` → `Douglas Preston/Relic/`
- `{author}/{series}/{seriesPart:00} - {title}` → `Douglas Preston, Lincoln Child/Pendergast/01 - Relic/`

## Filesystem Scan Trigger

**Purpose:** Trigger Plex/Audiobookshelf to scan filesystem after organizing files for users with disabled filesystem watchers.

**Configuration:**
- Plex: `plex.trigger_scan_after_import` (boolean, default: false)
- Audiobookshelf: `audiobookshelf.trigger_scan_after_import` (boolean, default: false)
- Audiobookshelf: `audiobookshelf.ebook_library_id` (string, default: empty = audiobook library) — library scanned after an ebook import

**UI:**
- Checkbox toggle in both Plex and Audiobookshelf settings tabs
- Audiobookshelf: "Ebook Library" dropdown under the checkbox, shown while it is on ("Same as audiobook library" = empty); a saved id not in the loaded list shows as "Unknown library (<id>)" so the stale value stays visible
- `PUT /api/admin/settings/audiobookshelf` `ebookLibraryId`: string, trimmed, `''` clears; omitted keeps the saved value; any other type → 400, nothing saved. `GET /api/admin/settings` → `audiobookshelf.ebookLibraryId` (`''` when unset)
- Default: Unchecked (disabled)
- Help text: "Only enable this if you have [Plex/Audiobookshelf]'s filesystem watcher (automatic scanning) disabled. Most users should leave this disabled and rely on [Plex/Audiobookshelf]'s built-in automatic detection."

**Behavior:**
- When enabled: After `organize_files` job completes, RMAB triggers filesystem scan in media server
- Library scanned: audiobook import → audiobook library; ebook import → Audiobookshelf ebook library when set, else audiobook library (Plex: always the audiobook library)
- When disabled: User relies on media server's filesystem watcher or manual scans
- Error handling: Scan failures logged but don't fail organize job (graceful degradation)

## Plex Format Coercion

**Purpose:** Rename audiobook files to Plex-recognized extensions (`.mp4` → `.m4b`, single-file `.m4a` → `.m4b`) before the library scan. Prevents Plex silently ignoring `.mp4` audiobooks. Rename-only — no transcoding. See: [phase3/file-organization.md](phase3/file-organization.md#plex-format-coercion).

**Configuration:**
- Key: `plex_format_coercion_enabled` (boolean, default: `true`)
- Read contract: `value !== 'false'` enables (default-on)
- Configurable in: Setup wizard (Paths step), Admin settings (Paths tab)

**UI:**
- Checkbox toggle in PathsTab, between metadata tagging and chapter merging
- Default: Checked (enabled)
- Label: "Coerce file formats for Plex compatibility"
- Sub-text: "Rename .mp4 audiobook files (and single-file .m4a) to .m4b before Plex scans. No re-encoding."

**Behavior:**
- When enabled: After organize, rename files per coercion table before scan trigger
- When disabled: Files left as-is (Plex may silently skip `.mp4`)
- Failure isolation: Rename errors logged but don't fail organize job
- Universal (Plex + ABS) — rename is lossless, no per-backend distinction

## Validation Flow

**Plex, Download Client, Paths:**
1. User modifies settings (URL, credentials, paths)
2. User clicks "Test Connection" or "Test Paths"
3. System validates settings
4. On success: "Save Changes" button enabled
5. On failure: Error shown, "Save Changes" remains disabled

**Prowlarr (special handling):**
1. **On tab load:** Current indexer configuration loaded from database automatically
2. **Changing indexer settings** (enable/disable, priority, seeding time, RSS):
   - No test required
   - Can save immediately if URL/API key unchanged
3. **Newznab server (#635):** one hint under the URL (`NEWZNAB_HINT`, `src/components/admin/indexers/newznab-hint.ts`, also in the wizard): "A Newznab server (one indexer, or NZBHydra2) also works here, for Usenet only." Labels stay Prowlarr.
   - Test/Fetch reads `serverType` (`prowlarr`|`newznab`). The list's type is the saved `prowlarr.serverType` (settings GET), or the other one while `prowlarr.redetect` is set (client only). A result of another type clears the configured indexers (`onClearIndexers`, even after "Keep saved indexers") and says why; `redetect` = result differs from the saved type (kept off the object when false, so a test alone leaves no unsaved change). While the found type differs from the saved one, a Test does not reload the saved list (it would be read as the saved type). A list fetched from a server of the other type (`IndexerManagement` `serverType` prop = the list's type) has no live Add buttons. "Newznab server detected" and the amber type-changed note show only for the URL and key the fetch used; the note goes once indexers are added again. Test, Refresh and the end of a save change only the fields they own (functional updaters), so an edit made meanwhile is kept; the test message goes after a save. A Test answer counts only while the URL and key on screen are the ones it sent (else ignored: no result, type or validation); one that ends while a save runs is shown after that save (#661).
   - Newznab Test message: `Connected to a Newznab server (<serverName>), Usenet only. Found 1 indexer`, plus `. Searches find nothing until a Usenet client (SABnzbd or NZBGet) is added under Download Client` when `GET download-clients` has no enabled Usenet client.
   - Save (`saveIndexerServer` in `lib/helpers.ts`): `PUT prowlarr {url, apiKey, redetect?}`; a refusal shows the route's `error` as returned (e.g. a URL with `?` or `#`); the answer's `serverType` replaces the shown one and `redetect` is dropped (`withSavedServerType`), except when `serverTypeConfirmed:false`, whose `message` is shown as an error: `redetect` then stays in the settings but not in the saved snapshot (`savedSnapshotOf`), so Save stays enabled and the next save probes again. That pending `redetect` is an Indexers change only: other tabs compare settings without it (and the E-book save stores a snapshot without it). A `redetect` the save did not send (set by a Test that ended meanwhile) stays after a confirmed save while the found type is not the stored one (#661). While `redetect` is set the list on screen (built for the found type) is sent with every save (`useConfiguredIndexers(setMessage, redetectPending)`), so a save that confirms the type and clears the stored list stores it again. `indexersCleared` with no list in the save reloads the list once (a failed reload shows one error instead: "Settings saved, but the indexer list could not be reloaded. On the Indexers tab, test the connection to reload it.", which a successful Test clears like the load-failure banner, `isIndexerLoadFailureMessage`; #664) and shows "Settings saved. The server type changed, ...".
4. **Changing URL or API key:**
   - Validation required before saving
   - User clicks "Test Connection"
   - On success: Indexers refresh automatically, "Save Changes" enabled
5. **Button text adapts:**
   - "Test Connection" when URL/API key changed
   - "Refresh Indexers" when connection info unchanged

**Saved credentials in test and save routes** (`resolveSecretForUrl`, `src/lib/utils/saved-credential.ts`; loaders in `src/lib/services/saved-credentials.service.ts`):
- A masked secret (`••••…`; `********` for download clients; empty for ABS test / download clients with a saved password) means "use the saved one"
- Reused only when the URL being tested or saved equals the saved URL (`isSameServiceUrl`: same origin + path, trailing slash ignored) → else 400 "re-enter … for the new address" naming where to find it (`CREDENTIAL_HELP`); nothing is saved or contacted
- Test routes: `setup/test-abs` (`audiobookshelf.server_url`), `admin/settings/test-plex` (`plex_url`), `admin/settings/test-prowlarr` (`prowlarr_url` → `PROWLARR_URL`), `admin/settings/download-clients/{test,categories}` (client by `clientId`), legacy `test-download-client` (the same-type client saved at that URL)
- Save routes: `PUT admin/settings/plex`, `prowlarr`, `audiobookshelf`, `download-clients/[id]`, legacy `download-client` (checked before anything is written)
- OIDC (`PUT admin/settings/oidc`): masked or empty `clientSecret` keeps the saved secret only for the saved `oidc.issuer_url`; empty issuer = OIDC disabled (`oidc.enabled` saved false), no secret needed; all OIDC keys written in one transaction (`ConfigurationService.setManyAtomic`). Settings UI shows the route's `error` text and saves registration settings even if the OIDC save is refused
- Notifications (`PUT admin/notifications/[id]`): Apprise/ntfy masked secrets kept only while `serverUrl` is unchanged (ntfy: empty = `https://ntfy.sh`) → else 400 listing the fields to re-enter; Discord/Pushover unchanged (see notifications.md)
- BookDate (`POST bookdate/config`) without a new `apiKey`: saved key kept only for the same provider and, for custom, the same `baseUrl`. Other built-in provider → 400; switching to custom → stored empty; new custom `baseUrl` with a non-empty saved key → 400 re-enter. `clearApiKey: true` (custom only; UI checkbox "This endpoint needs no API key") stores an empty key. Built-in provider with no saved key → 400 "There is no saved API key for this provider. Enter one."
- `CREDENTIAL_HELP` kinds: audiobookshelf, plex, prowlarr, downloadClient, oidc, apprise, ntfy, bookdate

**BookDate (Admin Settings):**
1. **On tab load:** Current BookDate global configuration loaded from database automatically
2. **Changing AI provider:** Resets model selection
3. **Test connection:** Required to fetch available models before saving
4. **Changing API key:** Must test connection to verify and fetch models
5. **Saving configuration:** Validates all fields (provider, API key, model)
6. **Note:** Library scope and custom prompt are now per-user settings (configured in BookDate page)
7. **Clear swipe history:** Confirmation dialog, removes ALL users' swipes and cached recommendations
8. No "Save Changes" button - uses dedicated "Save BookDate Configuration" button
9. Accessible to admins only

**BookDate (User Preferences - in `/bookdate` page):**
1. **Settings icon:** Opens modal with per-user preferences
2. **Library scope:** Full library or rated books only (default: full)
3. **Custom prompt:** Optional text (max 1000 chars, default: blank)
4. **Save:** Updates user preferences immediately
5. Accessible to all authenticated users

**Validation state resets when:**
- Plex: URL or token modified
- Prowlarr: URL or API key modified (NOT indexer config)
- Download Client: URL, username, or password modified
- Paths: Directory paths or template modified

## API Endpoints

**GET /api/admin/settings**
- Returns all config (passwords masked as ••••)
- Admin auth required

**GET /api/admin/settings/prowlarr/indexers**
- Returns current indexer configuration merged with available Prowlarr indexers
- Loads saved settings (enabled, priority, RSS, categories, seeding time, ratio limit, remove-after-processing) from database
- Per-indexer fields mapped by `toSavedIndexerConfig()` (`src/lib/utils/indexer-config.ts`); identity (name, protocol) from Prowlarr
- Merges with live indexer list from Prowlarr
- Admin auth required

**PUT /api/admin/settings/plex**
- Updates Plex config
- Requires prior successful test if URL/token changed

**PUT /api/admin/settings/prowlarr**
- Updates Prowlarr URL and API key
- Requires prior successful test if values changed

**PUT /api/admin/settings/audible**
- Updates Audible region
- Body: `{ region: string, languageFilter?: boolean }` (any key of `AUDIBLE_REGIONS`, see [integrations/audible.md](integrations/audible.md#region-configuration)); non-boolean `languageFilter` → 400 before any write
- Unknown region → 400 listing valid codes; success clears config cache, re-inits AudibleService, queues `audible_refresh` (job errors logged, not returned)

**PUT /api/admin/settings/prowlarr/indexers**
- Updates indexer configuration (enabled, priority, RSS, categories, seeding time, ratio limit, remove-after-processing)
- No test required if URL/API key unchanged
- Saves only enabled indexers to database, each normalized by `toSavedIndexerConfig()`
- Body: `{ indexers: [...], flagConfigs?, allowEmpty? }`; body not JSON or `indexers` not an array → 400
- Torrent `seedingTimeMinutes` / `ratioLimit` (usenet not checked, discarded): missing ok (→ 0), else finite number ≥ 0 → else 400 `<name>: <field> must be a number of 0 or more` (`invalidIndexerLimit()`); nothing saved
- Empty list while indexers are saved and `allowEmpty !== true` → 409 (nothing saved, flags included). The settings page sends `allowEmpty: true` only for a confirmed connection-change clear or when the admin removed every loaded indexer

**GET /api/admin/settings/indexer-options**
- Returns `{ skipUnreleased: boolean, releaseLanguage: ReleaseLanguageOptions }`
- Default ON: missing or non-`'false'` value resolves to `true`
- Admin auth required

**PUT /api/admin/settings/indexer-options**
- Updates indexer-wide auto-search options
- Body: `{ skipUnreleased: boolean, releaseLanguage?: ReleaseLanguageOptions }`. Omit the filter to keep the saved value.
- Validates before writing both settings in one transaction (category `indexer`).
- No connection test required

**PUT /api/admin/settings/download-client**
- Updates download client config
- Requires prior successful test if credentials changed

**PUT /api/admin/settings/paths**
- Updates paths and audiobook organization template
- Requires prior successful test if paths or template changed
- Body: `{ downloadDir, mediaDir, audiobookPathTemplate, metadataTaggingEnabled, chapterMergingEnabled }`

**Test Endpoints (authenticated, handle masked values):**
- POST /api/admin/settings/test-plex - Tests Plex connection, uses stored token if masked, returns libraries
- POST /api/admin/settings/test-prowlarr - Tests connection, uses stored API key if masked, returns indexers
- POST /api/admin/settings/test-download-client - Tests qBittorrent/Transmission, uses stored password if masked
- POST /api/setup/test-paths - Validates paths writable and template format, returns `{success, message, templateValidation: {isValid, error?, previewPaths?}}`

**BookDate Endpoints:**
- GET /api/bookdate/config - Get global BookDate configuration (API key excluded, admin only)
- POST /api/bookdate/config - Save/update global BookDate configuration (admin only)
- POST /api/bookdate/test-connection - Test AI provider connection and fetch available models (requires admin after setup)
- DELETE /api/bookdate/swipes - Clear ALL users' swipe history and cached recommendations (admin only)
- GET /api/bookdate/preferences - Get user's preferences (libraryScope, customPrompt)
- PUT /api/bookdate/preferences - Update user's preferences (all authenticated users)

## Features

- Password visibility toggle
- Mandatory "Test Connection" buttons per tab
- "Save Changes" disabled until current tab validated
- Test result display (success/error messages)
- Toast notifications for save confirmations
- Form validation with Zod schemas
- Reuses setup wizard connection test endpoints
- Visual warning when validation required

## Security

- Admin role required
- Passwords never returned in GET (masked)
- Connection tests validate before saving
- HTTPS required in production

## Validation

**Plex:** Valid HTTP/HTTPS URL, non-empty token, library ID selected
**Prowlarr:** Valid URL, non-empty API key, ≥1 indexer configured, priority 1-25, seedingTimeMinutes ≥0, ratioLimit ≥0 (torrents only; decimal, `0` = no requirement), rssEnabled boolean
**Download Client:** Valid URL, credentials required, type must be 'qbittorrent', 'transmission', or 'sabnzbd'
**Paths:** Absolute paths, exist or creatable, writable, cannot be same directory, template must contain `{author}` or `{title}`

## Tech Stack

- React Hook Form
- Zod validation
- Tab/sidebar navigation
- Toast notifications

## Fixed Issues ✅

**1. Settings Save Without Validation**
- Issue: Users could save invalid/broken settings (wrong URLs, bad credentials, invalid paths)
- Cause: No validation enforcement before save
- Fix: Added mandatory "Test Connection"/"Test Paths" buttons per tab, disabled "Save Changes" until validated
- Behavior: Now matches wizard flow - test first, then save

**2. Testing with Masked Credentials**
- Issue: Test connection failed because it was testing with masked `••••` values instead of actual credentials
- Cause: Test endpoints didn't handle masked values, tried to authenticate with literal `••••••••`
- Fix: Created authenticated test endpoints that read actual values from database when masked values detected
- Endpoints: `/api/admin/settings/test-plex`, `/test-prowlarr`, `/test-download-client`
- Behavior: Users can test without re-entering unchanged passwords

**3. Indexer Configuration Workflow**
- Issue: Indexer settings required re-testing before saving, current settings weren't loading, workflow confusing
- Cause: Indexers only loaded after test, changing any indexer setting invalidated connection
- Fix:
  - Load current indexer config from database on tab load (GET `/api/admin/settings/prowlarr/indexers`)
  - Track which values changed (URL/API key vs indexer config)
  - Only require test if URL/API key changed
  - Allow saving indexer config changes without re-testing connection
  - Button text adapts: "Test Connection" vs "Refresh Indexers"
- Behavior: Natural workflow - see current settings, modify indexers, save immediately

**4. Indexer Ratio Limit Reset on Save (#319, #282)**
- Issue: torrent indexer Ratio Limit showed `0` after a page reload; saving anything on the Indexers tab wrote `ratioLimit: 0` for every torrent indexer, so seeding cleanup removed torrents on seeding time alone
- Cause: `fetchIndexers()` in `src/app/admin/settings/page.tsx` rebuilt each indexer by hand and left out `ratioLimit`; the GET and PUT routes kept their own copies of the same field list
- Fix: one mapping, `toSavedIndexerConfig()` (`src/lib/utils/indexer-config.ts`), used by the page, GET and PUT, and setup completion (`POST /api/setup/complete`); round trip covered by `tests/app/admin-settings-indexer-roundtrip.test.tsx`
- Upgrade note: ratio limits already reset to `0` by this bug cannot be recovered; re-enter them per indexer (Settings → Indexers → Edit) and save

**5. Indexer Settings Wiped When Prowlarr Was Unreachable**
- Issue: GET indexers failed → Indexers tab showed an empty list → any save on that tab PUT `[]`, wiping `prowlarr_indexers` and `indexer_flag_config`
- Fix (`useConfiguredIndexers`, `src/app/admin/settings/lib/useConfiguredIndexers.ts`):
  - `indexersLoaded`: true after a successful GET (incl. via Test Connection or Fetch Indexers) or a confirmed connection-change clear; a later failed refresh keeps it and the edits
  - `savePlan`: PUT indexers/flags only when loaded AND changed (or cleared); `allowEmpty` only for a clear or "removed every loaded indexer". A Prowlarr returning 200 with no indexers + an unrelated save → no PUT
  - Not loaded: add/edit/remove and flag rules are disabled with a note (`IndexerManagement` `lockedReason`, fieldsets); save stores URL/key/options only and says so; after saving a changed connection the list is fetched again
  - Connection-change confirm also appears when the list was not loaded (`useIndexersSettings`: `count > 0 || !indexersLoaded`). Not loaded → extra choice "Keep saved indexers" (same Prowlarr at a new address): tests without clearing; after saving, the list is loaded from the new address. "Continue" = different instance: clears indexers
  - Flag rules are instance-independent: sent (`flagConfigs`) only when they were loaded (`savePlan.saveFlags`); a clear after a failed load leaves `indexer_flag_config` untouched (PUT without `flagConfigs` = unchanged). Flag editing stays locked until they load
  - Saving while the list is unavailable (or still loading) reports success and says the saved indexers were left as they are
  - PUT refuses an empty list over saved indexers without `allowEmpty` (protects older open tabs)

## Notifications

**Purpose:** Configure notification backends to receive alerts for audiobook request events.

**Configuration:**
- Multiple backends per type (Discord, Pushover)
- Per-backend event subscriptions (4 events)
- Encrypted sensitive values (webhook URLs, API keys)
- Enable/disable toggle per backend

**UI (NotificationsTab):**
- Type selector cards: Discord (indigo "D"), Pushover (blue "P")
- Grid layout for configured backends (3 columns)
- Card shows: type icon, name, enabled status, event count
- Edit/delete actions per card

**Modal (NotificationConfigModal):**
- Type-specific forms (Discord: webhook/username/avatar, Pushover: keys/priority)
- Event subscription checkboxes (4 events)
- Enable/disable toggle
- Test button (sends sample notification)
- Password masking for sensitive values
- Field help text from provider `configFields[].helpText`; Apprise Tag: `{user}` = requester's tag-safe username, Config Key only (see notifications.md)

**Event Types:**
- Request Pending Approval - Admin approval required
- Request Approved - Approved (manual or auto)
- Request Available - Available in library
- Request Error - Failed at any stage

**Validation:**
- Name required
- Discord: webhook URL required
- Pushover: user key + app token required
- At least one event selected

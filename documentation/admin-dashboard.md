# Admin Dashboard

**Status:** ✅ Implemented

Comprehensive overview of system metrics, active requests, download monitoring, and quick access to settings.

## Sections

- **Metrics:** Total requests, active downloads, completed/failed requests, total users, system health
- **Requests Awaiting Approval:** Grid of requests pending admin approval (approve/deny buttons, auto-refresh)
- **Active Downloads:** Real-time table with title, progress, speed, ETA
- **Request Management:** Full-featured table with filtering, sorting, pagination
- **Quick Actions:** Links to settings, users, scheduled jobs, system logs

## Data Sources

**GET /api/admin/metrics**
- Total requests (all time)
- Active downloads (status: 'downloading')
- Completed requests (status: 'downloaded' or 'available', last 30 days)
- Failed requests (status: 'failed', last 30 days)
- Total users (`deletedAt: null`, same filter as the Users page)
- System health indicators

**GET /api/admin/downloads/active**
- Request ID, title, progress %, speed, ETA, user

**GET /api/admin/requests** (Paginated)
- Query params: `page`, `pageSize` (10|25|50|100), `search`, `status`, `type` (`audiobook`|`ebook`), `userId`, `sortBy`, `sortOrder`; a non-numeric `page` is page 1
- Returns: `requests[]`, `total`, `page`, `pageSize`, `totalPages`
- Sorting: createdAt (default), completedAt, title, user, status
- Filtering: by status, by type, by user, text search (title/author: the requested ones, or in Audiobookshelf mode the linked library item's for a followed `available` audiobook request, #325a)
- Rows: `title`/`author`/`asin` are the requested ones (every row action, both interactive search modals and Adjust Search Terms use them); `displayTitle`/`displayAuthor` are the shown ones (the library's edition for a followed request, else the same); `libraryAsin` is the effective library ASIN or null. The table shows `displayTitle ?? title`. The title sort stays on the requested title.
- `type`: allowlist (`VALID_TYPES`); `all`, missing or any other value = no type filter (never reaches Prisma)
- `inLibrary` (boolean, #212): the book is in the library or being imported (`deleteTouchesLibrary`); bulk delete skips these. Derived; `filePath`/`plexGuid`/`placedEbookFiles` are read, never returned

**GET /api/admin/requests/recent** (Legacy)
- Request ID, title, user, status, created/completed dates
- `title`/`author` requested, `displayTitle`/`displayAuthor` shown, `libraryAsin` effective: as the list above (#325a)
- Limited to 50 entries, no filtering
- No download fields (no `torrentUrl`); the response goes out through `stripProwlarrKeyFromResults()`: no indexer key

**GET /api/admin/requests/pending-approval**
- Requests with status 'awaiting_approval', includes audiobook + user details
- Returns: requests array, count

**POST /api/admin/requests/[id]/approve**
- Action: 'approve' (set status to 'pending', trigger search) or 'deny' (set status to 'denied')
- Validates request is in 'awaiting_approval' status

**GET /api/admin/users**
- User ID, Plex ID, username, email, role, avatar, created/updated dates, last login, request count, autoApproveRequests
- `localLoginEnabled`: `isLocalLoginEnabled()` (shows the Add User button)
- `discordUserId` per user (null = not linked). The page shows it (`Discord: <id>` under the name) and the Discord user ID field in the permissions dialog (`DiscordAccountField.tsx`: Save, Unlink, inline 15-20 digit check, the route's 409 text) only when the Discord bot is configured (`GET /api/admin/settings/discord` → `isConfigured`, [integrations/discord-bot.md](integrations/discord-bot.md))

**POST /api/admin/users** (#77)
- Admin session only (`requireAuth` + `requireAdmin`; not on the API-token allowlist → tokens 403)
- Body `{ username, password }` (`AUTH_JSON_BODY_LIMIT_BYTES`, zod strings; other keys ignored)
- Creates a local user via `createLocalAccount`: role `user`, `isSetupAdmin` false, `registrationStatus` approved, `lastLoginAt` null, whatever `auth.registration_enabled` / `auth.require_admin_approval` say
- 201 `{ user: { id, plexUsername, role, authProvider } }`; password never logged or returned
- Errors (`{ error, message }`): 403 local login off (`Local login is not enabled, so local users cannot be added`); 400 rule message (username min 3, password required / min 8 unless `ALLOW_WEAK_PASSWORD`) or `Username and password are required` (missing, non-string, bad JSON); 409 `That username is already taken`; 500 `Failed to add user`

**PUT /api/admin/users/[id]**
- Update user role (user/admin), autoApproveRequests (true/false/null)
- Prevents self-demotion

**DELETE /api/admin/users/[id]** (#244)
- Soft delete for every provider (local, Plex, OIDC, older rows without a provider): sets `deletedAt`/`deletedBy`, frees the sign-in keys, clears `loginTokenHash` and `authToken` (Plex account token / local password hash); requests and history stay with the deleted row
- Refused: own account (403, checked first, same rule for every provider), setup admin (403), missing (404), already deleted (400, also when a concurrent delete wins: `updateMany` on `deletedAt: null`)
- Returning user: signing in again creates a new account. Rules + freed key format: [backend/services/auth.md](backend/services/auth.md#deleting-users)
- Clears `discordUserId` (the Discord account can then be linked to another user)

**PUT /api/admin/users/[id]/discord** (#231; called by the Users page field)
- Admin session only (`requireAuth` + `requireAdmin`; not on the API-token allowlist → tokens 403). An admin may link their own account: only `discordUserId` is written, never the role
- Body `{ discordUserId }` (`AUTH_JSON_BODY_LIMIT_BYTES`; other keys ignored): a Discord user ID, trimmed, 15-20 digits, no leading zero (`^[1-9]\d{14,19}$`); `null` or `''` unlinks
- One write, `updateMany` on `{ id, deletedAt: null }`: 200 `{ user: { id, discordUserId } }`; info log `Discord account linked`/`unlinked` with `userId`, `adminId`, `discordUserId` (null on unlink)
- Errors: 400 `ValidationError` (`Discord user ID must be 15 to 20 digits, not starting with 0, or empty to unlink`; missing field, wrong type, bad JSON); 404 `User not found` (missing or deleted); 409 `Conflict` `This Discord account is already linked to another user` (unique index); 413 over the limit; 500 `Failed to update Discord link`
- Rules for using the link: [backend/services/auth.md](backend/services/auth.md#discord-identity-link)

**GET /api/admin/settings/auto-approve**
- Get global auto-approve setting (boolean)

**PATCH /api/admin/settings/auto-approve**
- Update global auto-approve setting (boolean)

**GET /api/admin/logs**
- Query params: page, limit, status, type, search, dateFrom, dateTo, hasError, userId, audiobookQuery
- limit: one of 25/50/100 (default 50; invalid values clamp to 50)
- status: 'all' or one of pending/active/completed/failed/delayed/stuck
- type: 'all' or any job type key
- dateFrom / dateTo: ISO UTC strings; invalid dates silently dropped
- hasError: 'true' or '1' → `status in (failed, stuck) OR errorMessage IS NOT NULL`
- userId: uuid → filters via `request.userId`
- audiobookQuery: free text → OR-contains (case-insensitive) on `request.audiobook.{title,author}`
- search: free text → 6-column OR: bullJobId (startsWith, case-sensitive), errorMessage (contains-i), events.some.message (contains-i), request.audiobook.title/author (contains-i), request.user.plexUsername (contains-i)
- hasError + search combine under top-level `AND`; other filters compose via AND on `where`
- Where-builder: exported `buildLogsWhere(params)` in route file (pure, testable)
- Returns: `{ logs, pagination: { page, limit, total, totalPages } }`

## Request Management Features

- **Filter Bar:**
  - Text search (title/author, 300ms debounce)
  - Status dropdown (all statuses)
  - Type dropdown (All Types / Audiobooks / Ebooks; shown even with the ebook sidecar off, since earlier ebook requests stay listed)
  - User dropdown (all users)
  - Clear filters button (shown when search, status, type or user is set)
  - Layout: stacked below 640px; from 640px one row that wraps (`sm:flex-wrap`) instead of shrinking the search box below 240px, so no control is clipped by the card
- **Sortable Columns:** Click headers to sort by title, user, status, requested, completed
- **Pagination:** Page navigation, page size selector (10/25/50/100), results count
- **URL State:** Filters/sort/page stored in URL query params (shareable, bookmarkable); defaults left out (`status`/`type` = all, page 1, pageSize 25); back/forward restores them; changing a filter resets to page 1
- **API URL:** every string filter (`search`, `status`, `type`, `userId`, `sortBy`, `sortOrder`) is `encodeURIComponent`-encoded, so a crafted page URL cannot add API params
- **Actions:** Delete, cancel, manual search, fetch ebook (via dropdown)
- **Bulk actions (#212):** a checkbox column (page-only header select) and a bar fixed at the bottom: Approve, Deny, Cancel, Delete on the selected rows, one request at a time through the single routes; auto-refresh pauses while anything is selected. → [admin-features/bulk-request-actions.md](admin-features/bulk-request-actions.md)

## Features

- Auto-refresh every 10 seconds (SWR); the requests table pauses it while rows are selected or a bulk run is going
- A failed metrics or downloads poll shows the full-page error only before the first load; afterwards the dashboard stays with a `role="alert"` line (a bulk run in the table keeps going)
- Back to Home button in header
- Admin role required
- Real-time progress updates
- **Requests Awaiting Approval Section:**
  - Only visible when pending approval requests exist
  - Grid layout (3 columns on desktop)
  - Book cards with cover, title, author, user info, timestamp
  - Approve (green) and Deny (red) buttons
  - Loading states during approval/denial actions
  - Toast notifications for success/errors
  - Mutates pending-approval, recent requests, metrics caches on action

## Navigation

- `/admin/jobs` - Scheduled jobs management (trigger, edit schedule, enable/disable)
- `/admin/settings` - System settings (Plex, Prowlarr, paths)
- `/admin/users` - User management (view users, add local users, change roles)
- `/admin/logs` - System logs (view job history, errors, filter by status/type)

## User Management Features

- List all users with avatar, email, role, request count, last login, autoApproveRequests
- Add User (#77, `src/components/admin/users/AddUserDialog.tsx`): header button only when `localLoginEnabled`; dialog (page dialog style, bottom sheet on mobile) with Username, Password, Confirm Password, Cancel / Add User. Mismatch checked client-side; server messages inline under the field they name (else at the form bottom), `role="alert"`, focus moves to the first field with an error (else Username). Success: dialog closes, toast `User "<username>" added`, list refetched. Escape/Cancel/backdrop ignored while adding; closing returns focus to the Add User button. `role="dialog"` on a div around the form; the backdrop is a sibling (a text selection dragged out of a field never closes it). Header action row wraps (`flex-wrap`), no sideways scroll at 320 px
- Edit user roles (user/admin)
- Cannot change own role (security)
- Delete (`UserActionsCell`, `src/components/admin/users/UserActionsCell.tsx`): shown for local, Plex and OIDC users, never for the setup admin or yourself (current user from `useAuth`). OIDC rows show "OIDC Managed" instead of Edit Role
- Table (sm and up): `px-4` cells and the email truncated at 16rem (full address on hover), so the actions column (Edit Role or OIDC Managed, plus Delete) fits at 1280 px
- Delete confirmation (`deleteUserConfirmMessage`): the account is closed and signed out everywhere + request count kept (singular/plural, or "no requests") + what signing in again does for that provider (Plex: new User account; OIDC: a new account (role from the OIDC admin mapping), pending with admin approval; local: register again, pending when approval is required)
- Shows request count per user
- Role badges (purple for admin, gray for user)
- **Global Auto-Approve Toggle:**
  - Checkbox at top: "Auto-approve all requests by default"
  - Updates Configuration.auto_approve_requests
- **Per-User Auto-Approve Control:**
  - Dropdown: Use Global (null), Always Auto-Approve (true), Always Require Approval (false)
  - Updates User.autoApproveRequests
  - Shows effective setting (considers global + per-user)

## System Logs Features

- Real-time job monitoring (10s SWR refresh; pauses on interact)
- **Filter row (5 pickers):** Status · Job Type · Date Range · User typeahead · Audiobook free-text
  - Status: dropdown over VALID_STATUSES (from `src/app/admin/logs/types.ts`); labels via `STATUS_OPTIONS` in `src/lib/constants/log-filters.ts`
  - Job Type: dropdown over `JOB_TYPE_LABELS` insertion order (`src/lib/constants/job-labels.ts`)
  - Date Range: presets (Last hour / 24h / 7d / 30d / Custom / All time) — default = Last 7 days (Zach #1); Custom uses `<input type="datetime-local">` rendered as local time, wired as UTC ISO
  - User: typeahead via `useUserSearch` (fetch-once from `/api/admin/users`, SWR-cached, in-memory filter, max 10 suggestions); selection sets `userId = User.id`
  - Audiobook: free-text → server-side OR-contains on title/author (Zach #4 — no picker)
- **Active filter chips:** dismissable `<button aria-label="Remove filter: X">` strip; NOT sticky (Zach #6 — scrolls with content). Errors-only renders as a chip when active.
- **Clear all filters:** visible only when ≥1 filter or the search input is non-default
- **Pause-on-interact reasons (registered to `useAutoRefreshControl`):**
  - `logs-status-dropdown`, `logs-type-dropdown`, `logs-date-picker`, `logs-user-typeahead`, `logs-book-input`
  - Leaving pause is debounced 250 ms; on provider unmount the debounce is cleared and later `unregister` calls (children unmount after the provider's cleanup) arm no new timer
- **URL = source of truth** via `useLogsUrlState` (`src/app/admin/logs/hooks/`); param names exported as `LOG_PARAMS`; same names used by `/api/admin/logs`
- Shows related audiobook/user for request jobs
- Expandable error messages, duration calc, attempt tracking, Bull job ID
- Pagination: page-size selector (25 / 50 / 100), default 50

## Fixed Issues

- **#215 Total users counted deleted users:** `GET /api/admin/metrics` used `prisma.user.count()` with no filter, so the dashboard total ran higher than the Users page. Fix: `deletedAt: null`. Related lockout flags: [backend/services/auth.md](backend/services/auth.md#fixed-issues).

## Tech Stack

- React Server Components + SWR
- Tailwind CSS
- Prisma aggregations for metrics
- Database queries with indexing

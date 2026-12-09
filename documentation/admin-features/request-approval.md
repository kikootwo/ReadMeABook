# Request Approval System

**Status:** ✅ Implemented | Admin approval workflow for user requests with global & per-user auto-approve controls

## Overview
Allows admins to review and approve/deny user requests before they are processed. Supports global auto-approve toggle and per-user auto-approve overrides. Interactive search requests store pre-selected torrents when approval is required.

## Key Details

### Request Statuses
- **awaiting_approval** - New status for requests pending admin approval
- **denied** - New status for requests rejected by admin
- **pending** - Status after approval (triggers search job)
- Applies to all existing statuses: pending, searching, downloading, processing, downloaded, available, failed, cancelled, awaiting_search, awaiting_import, warn

### Configuration Keys
- `auto_approve_requests` (Configuration table) - Global setting (true/false string)
- `User.autoApproveRequests` (User table) - Per-user override (boolean, nullable)
  - `null` = Use global setting
  - `true` = Always auto-approve for this user
  - `false` = Always require approval for this user

### Approval Logic

**When user creates request (automatic search via POST /api/requests):**
1. Check `User.autoApproveRequests`:
   - If `true` → Set status to 'pending', trigger search job, send approved notification
   - If `false` → Set status to 'awaiting_approval', wait for admin, send pending notification
   - If `null` → Check global `auto_approve_requests` setting
     - If 'true' → Auto-approve (status: 'pending', send approved notification)
     - Otherwise → Require approval (status: 'awaiting_approval', send pending notification)

**When user creates request with pre-selected torrent (interactive search):**
- **Via POST /api/audiobooks/request-with-torrent** (book detail page):
  1. Check approval requirements (same logic as above)
  2. If approval needed → Set status to 'awaiting_approval', store torrent in `selectedTorrent`, send pending notification
  3. If auto-approved → Set status to 'downloading', start download immediately, send approved notification

- **Via POST /api/requests/{id}/select-torrent** (existing request):
  1. Check if request already in 'awaiting_approval' status → Block with 403 error
  1a. A non-admin can't pick for a `denied` request → 403 `RequestDenied` (#232; the UI never offers it; admins unchanged)
  2. Check approval requirements based on CURRENT settings
  3. If approval needed → Set status to 'awaiting_approval', store torrent in `selectedTorrent`, send pending notification
  4. If auto-approved → Set status to 'downloading', start download immediately, send approved notification

**Admin approval actions:**
- **Approve:**
  - If request has `selectedTorrent` → Download that specific torrent (clear `selectedTorrent` field)
  - Admin-provided and stored picks pass the same check as user picks (`guardTorrentSelection` / `guardEbookSelection`); Anna's Archive picks get links rebuilt from `md5`; an unusable admin-provided pick → 400 (request stays `awaiting_approval`); an unusable stored user pick, or an Anna's Archive pick with no links left, is cleared with a warning and approval falls back to the automatic search
  - If no `selectedTorrent` → Trigger automatic search job (status: 'pending')
  - Unreleased audiobook with no usable pick + `indexer.skip_unreleased` ON → status `awaiting_release`, no search queued; `retry_missing_torrents` searches on release day (#556). Same check as request creation (`shouldWaitForRelease`, `src/lib/services/release-gate.ts`) on `Request.releaseDate`; undated, released, setting OFF or a failed setting read → search now. Ebook requests always search now (creation never holds them either)
  - Send approved notification (once; nothing more is sent when the search later starts)
- **Deny:** → Change status to 'denied', no further processing. A denied request stays denied for its user: `select-torrent` and `interactive-search` answer a non-admin 403 `RequestDenied` (#232)
- **Approve** also writes `Request.approvalBypassedBy = NULL` (clears an earlier record of a completion without approval, [database.md](../backend/database.md#requests)); deny leaves it

## API Endpoints

### POST /api/audiobooks/request-with-torrent
Create request with pre-selected torrent (book detail page interactive search)

**Auth:** User or Admin

**Request:**
```json
{
  "audiobook": { /* audiobook metadata */ },
  "torrent": { /* selected torrent data */ }
}
```

**Existing requests (409, nothing created; checked in this order):**
| Existing audiobook request | `error` | `message` |
|---|---|---|
| any user, `available` (or library match) | `AlreadyAvailable` | This audiobook is already in your library |
| any user, `downloaded` / `downloading` / `processing` / `awaiting_import` | `BeingProcessed` | This audiobook is being processed and will be available soon |
| any user, `awaiting_approval` | `AwaitingApproval` | A request for this audiobook is already awaiting admin approval |
| own, any other status except failed/warn/cancelled | `DuplicateRequest` | You have already requested this audiobook |
| another user, any other status except failed/warn/cancelled/denied | `AlreadyRequested` | This audiobook is already being requested by another user |
- First-check replies carry `requestStatus`, `isOwnRequest`, `requestedBy`; an own failed/warn/cancelled request is replaced (#312)
- To pick for an existing request use `select-torrent` / `select-ebook` (My Requests, search page and admin pass the request id, #281)

**Approval Check:**
- Checks approval requirements
- If needed → Status 'awaiting_approval', stores torrent, sends pending notification
- If auto-approved → Status 'downloading', starts download, sends approved notification

**Response (awaiting approval):**
```json
{
  "success": true,
  "request": { /* request with status: 'awaiting_approval' */ },
  "message": "Request submitted for admin approval"
}
```

**Response (auto-approved):**
```json
{
  "success": true,
  "request": { /* request with status: 'downloading' */ }
}
```

### POST /api/requests/[id]/select-torrent
Select torrent for existing request (request page interactive search)

**Auth:** User (owner) or Admin

**Request:**
```json
{
  "torrent": { /* selected torrent data */ }
}
```

**Approval Check:**
- Blocks if already in 'awaiting_approval' status
- Blocks a non-admin on a `denied` request: 403 `{ error: 'RequestDenied' }` (#232); admins can still pick
- An access request (#624), any status, any role: 409 `{ error: 'AccessRequest' }`, nothing written (`refuseAccessRequest`, `src/lib/services/access-request-guard.ts`: a `count` with `accessRequest: true` in its `where`, so the client's global omit cannot hide it). Same guard, same 409: interactive search, manual search, PATCH retry, admin add-torrent, admin retry-download, admin search-terms with `triggerSearch`, select-ebook, interactive-search-ebook, fetch-ebook, manual import into a named request (manual/bulk import never recycle an access request: `accessRequest: false` in their lookup and claim)
- Re-checks approval requirements based on CURRENT settings
- If needed → Status 'awaiting_approval', stores torrent, sends pending notification
- If auto-approved → Status 'downloading', starts download, sends approved notification

**Response (awaiting approval):**
```json
{
  "success": true,
  "request": { /* request with status: 'awaiting_approval' */ },
  "message": "Request submitted for admin approval"
}
```

**Response (auto-approved):**
```json
{
  "success": true,
  "request": { /* request with status: 'downloading' */ },
  "message": "Torrent download initiated"
}
```

### POST /api/requests/[id]/select-ebook
Apply an ebook pick to an ebook request, or to an available audiobook request's ebook (created if missing)

**Auth:** Admin: any request. User: own ebook request only; interactive search access required. Another user's request, or a user's audiobook request → 403; unknown or deleted id (or deleted parent) → 404

**Approval Check (non-admin):** `resolveAutoApprove()` (`src/lib/utils/permissions.ts`). If needed → ebook request `awaiting_approval`, pick stored in `selectedTorrent`, pending notification, `needsApproval: true`; else status `searching`, download starts, `request_approved` notification. Admins never need approval and get no notification.

### GET /api/admin/requests/pending-approval
Fetch all requests with status 'awaiting_approval'

**Auth:** Admin only

**Response:**
```json
{
  "success": true,
  "requests": [
    {
      "id": "uuid",
      "createdAt": "2026-01-15T12:00:00Z",
      "audiobook": {
        "title": "Book Title",
        "author": "Author Name",
        "coverArtUrl": "https://..."
      },
      "user": {
        "id": "uuid",
        "plexUsername": "username",
        "avatarUrl": "https://..."
      }
    }
  ],
  "count": 5
}
```

### POST /api/admin/requests/[id]/approve
Approve or deny a specific request

**Auth:** Admin only (session). An admin's API token may call it when both opt-ins hold (setting `api_tokens.allow_request_approval` and the token's `canApproveRequests`), approve only, with no `selectedTorrent` ([api-tokens.md](../backend/services/api-tokens.md#request-approval-opt-in-approve-only))

**Request:**
```json
{
  "action": "approve" | "deny"
}
```

**Approval Logic:**
- If request has `selectedTorrent`:
  - Downloads that specific torrent directly (status: 'downloading')
  - Clears `selectedTorrent` field after use
  - Message: "Request approved and download started with pre-selected torrent"
- If no `selectedTorrent`:
  - Triggers automatic search job (status: 'pending')
  - Message: "Request approved and search job triggered"
  - Unreleased audiobook + `indexer.skip_unreleased` ON: status `awaiting_release`, no job, `awaitingRelease: true`, message "Request approved; it will be searched on its release date (May 5, 2027)" (UTC day, en-US short); the dashboard toast shows this message
- Unusable stored pick: `selectionDropped: <reason>`, message "The user's selected release could not be used (<reason>). <message above> instead."
- All send approved notification

**Response (approve with pre-selected torrent):**
```json
{
  "success": true,
  "message": "Request approved and download started with pre-selected torrent",
  "request": { /* full request object with status: 'downloading' */ }
}
```

**Response (approve without pre-selected torrent):**
```json
{
  "success": true,
  "message": "Request approved and search job triggered",
  "request": { /* full request object with status: 'pending' */ }
}
```

**Response (approve, unreleased book waits):**
```json
{
  "success": true,
  "message": "Request approved; it will be searched on its release date (May 5, 2027)",
  "awaitingRelease": true,
  "request": { /* full request object with status: 'awaiting_release' */ }
}
```

**Response (deny):**
```json
{
  "success": true,
  "message": "Request denied",
  "request": { /* full request object with status: 'denied' */ }
}
```

**Errors:**
- `404` - Request not found
- `400` - Request not in 'awaiting_approval' status
- `400` - Invalid action (must be 'approve' or 'deny')
- API token callers: `403` on `action: 'deny'`; `400 ValidationError` on a `selectedTorrent` (not `null`); `403` when a gate fails (token flag, admin role, 90-day lifetime, setting), `503` when the setting cannot be read

**Shared approval service** (`src/lib/services/request-approval.service.ts`; the route is a thin wrapper, Discord's Approve / Deny buttons call the same `decideRequestApproval({requestId, action, adminId, adminSelectedTorrent?, via: 'web'|'discord'|'api_token'})`; token callers pass no release)
- Pick: `request-approval-selection.ts` (`chooseApprovalPick`: admin pick or stored pick through the download-selection guard → download / search / unavailable (503) / rejected (400))
- **Atomic claim** (`request-approval-start.ts`): `updateMany {id, status: 'awaiting_approval', deletedAt: null}`; only `count === 1` proceeds. A second approve or a deny racing it gets `400 InvalidStatus` + `currentStatus`; a row soft-deleted between read and claim → `404`. Download claim clears the stored pick (`selectedTorrent: null`) and `approvalBypassedBy`; search claim sets `pending`/`awaiting_release` and clears an unusable stored pick (`Prisma.DbNull`)
- **Rollback:** enqueue throws → row back to `awaiting_approval` with the stored pick and bypass record (gated on the claimed status and `deletedAt: null`), then the route's `500 ApprovalError` body. Not when the job was already queued (the queue's write of its Bull ID failed after `queue.add`; marked by `jobWasQueued`, `src/lib/utils/job-queued-error.ts`): logged, the request stays started, normal success response. If the rollback itself fails or matches nothing because a job moved the row on (claim kept), the notification and the Discord update still go, then the 500; a rollback that matches nothing because the request was deleted meanwhile (soft or hard) sends neither
- Response `request` = row **read right after the claim**, before the work is queued (with `audiobook`, `user`), so its `status` is the claimed one (`pending` / `awaiting_release` / `downloading` / `denied`); through `hidePlacementRecord` (never `placedEbookFiles`/`approvalBypassedBy`/`discordCards`). That read failing → the row as read before with the claim's fields applied (no 500)
- Result: a typed union (`ok` + status / pick source / dropped reason / release date, or `not_found`, `invalid_status`, `source_unavailable`, `pick_rejected`); `approvalMessage()` builds the web messages above. Discord shows fixed texts from the result fields, never a service message
- After the decision: approve always queues the `request_approved` notification once the claim stands (deny sends none), then `syncDiscordApprovalDecision(id, decision)` through the running-check facade, never awaited ([discord-bot.md](../integrations/discord-bot.md#approval-from-discord))
- Tests: `tests/api/approve-route.characterisation.test.ts` (every route branch), `tests/discord/approval-service.test.ts` (races, rollback, job already queued, read after the claim and its failure)

### Access requests (#624)
- First step of `approve()` for `accessRequest && type === 'audiobook'` (read with `omit: { accessRequest: false }`): `approveAccessRequest` (`src/lib/services/request-approval-access.ts`); every entry gets it (web, bulk approve posts to the route, Discord button `via: 'discord'`, token `via: 'api_token'`)
- Book in the library (`libraryHolding` + `grantable`, same test as the creator: another live `available` request for the ASIN that is not an access request, OR a `findPlexMatch` item whose `asin` equals the book's, case-insensitive; a looser match counts as not in the library here):
  - no admin pick → grant: compare-and-set → `available`, `approvalBypassedBy` NULL, `request_available` (no `request_approved`), tag step for this book, Discord told `approved`. Result `status: 'available'`, `accessGranted: true`, `accessTagged` (tag written or already on the item); route JSON `accessGranted: true` (absent for every other approval), message "Access granted: the book is already in the library"; token audit outcome `approved`, status `available`. Nothing queued, no rollback
  - admin pick → `400` (`pick_rejected`) "This asks for access to a book already in the library: approve it without a release.", nothing written
- Book left the library → the normal approval (admin pick downloads; else search with the release gate); its claim is `where accessRequest: true` and writes `accessRequest: false` in the same update; a rollback sets it back. `source_unavailable` / `pick_rejected` write nothing
- Every start claim states the flag it expects (`accessRequest: false` for a normal approval): a row read without its flag fails the claim (`invalid_status`) instead of searching
- The grant reads `system.backend_mode` before its compare-and-set: a throw there fails the approval with nothing changed. The grant passes `explicit: false` to `applyItemMarks` (never the Explicit flag)
- Lost compare-and-set (another decision, delete, withdraw) → `invalid_status` / `not_found` as for any request
- Discord Approve reply: "Approved. The book was already in the library, so nothing was downloaded." + " Access was granted in Audiobookshelf." only when `accessTagged`
- Tests: `tests/discord/approval-service.access.test.ts` (each `via`, the Discord button, races, left-library and its failures, pick, held through a request row, looser match, a read without the flag), `tests/api/access-request-guards.test.ts` (every route above, approval, delete, sweep, with the global omit emulated), `tests/api/access-request-responses.routes.test.ts`

### GET /api/admin/settings/auto-approve
Get global auto-approve setting

**Auth:** Admin only

**Response:**
```json
{
  "autoApproveRequests": true
}
```

### PATCH /api/admin/settings/auto-approve
Update global auto-approve setting

**Auth:** Admin only

**Request:**
```json
{
  "autoApproveRequests": true
}
```

**Response:**
```json
{
  "autoApproveRequests": true
}
```

### PUT /api/admin/users/[id]
Update user (includes autoApproveRequests field)

**Auth:** Admin only

**Request:**
```json
{
  "autoApproveRequests": true | false | null
}
```

## UI Features

### Admin Dashboard (/admin)
**Bulk approve and deny (#212):** the Request Management table's bar calls `POST /api/admin/requests/:id/approve` once per selected `awaiting_approval` request, one at a time (no admin pick; same responses, notifications and logs). [bulk-request-actions.md](bulk-request-actions.md)

**Requests Awaiting Approval Section:**
- Shows only when pending approval requests exist
- Grid layout with book cards (3 columns on desktop); each card is a `flex-col` with the action bar `mt-auto` (`data-testid="approval-actions"`), so the cards in one row end level
- Each card displays:
  - Book block: `ApprovalCardBook` (`src/app/admin/components/ApprovalCardBook.tsx`, #625)
  - Cover follows the square-covers preference: square `w-[5.5rem]`, else 2:3 `w-16`
  - Text column `flex-col justify-between`: title row (title semibold, `title` = full title, `truncate` with an ASIN, wraps without one; then **Ebook** pill on ebook requests or rose **Explicit** pill on a marked audiobook request while `useExplicitMarkEnabled()`; then the ⓘ, 28 px, only when `audibleAsin` is set)
  - With an ASIN: authors (`summarizeCredits`, as My Requests; the names truncate, " and N more" and " · <year>" (`audiobooks.year`) stay) and "Narrated by …" (same rule); the ⓘ details window has the stored strings
  - Without an ASIN (no ⓘ): the stored author (+ " · <year>") and narrator strings in full, wrapping; no hover-only text
  - Ebook requests: no narrator line (the request points at the audiobook's record)
  - Requester avatar + username, the relative time ("2 hours ago") on its own line under the name (no separator), `text-xs leading-5 gray-500`/dark `gray-400`, level with the cover's bottom; the name is never cut: it wraps (`break-words`)
  - Payload fields used: `explicit`, `audiobook.narrator`, `audiobook.year` (already in GET pending-approval)
  - Approve button (green, checkmark icon)
  - Search button (blue, magnifier icon) — opens InteractiveTorrentSearchModal
  - Deny button (red, X icon)
- **Info modal:** `AudiobookDetailsModal` rendered with `adminActions` prop containing Approve/Search/Deny buttons, allowing admin to review full book details (cover, description, series, genres, narrator, etc.) without leaving the approval workflow
- Auto-refreshes every 10 seconds (SWR)
- Loading states on buttons during approval/denial
- Success/error toast notifications ("Request approved"; for an unreleased book the API message, e.g. "Request approved; it will be searched on its release date (May 5, 2027)", and the row shows the "Awaiting Release" badge)
- Mutates multiple caches on action: pending-approval, recent requests, metrics

### Admin Users Page (/admin/users)
**Global Auto-Approve Toggle:**
- Checkbox at top of page
- Label: "Auto-approve all requests by default"
- Updates `auto_approve_requests` configuration
- Optimistic UI update with revert on error
- Toast notification on success/error

**Per-User Auto-Approve Control:**
- Each user row has toggle dropdown:
  - "Use Global Setting" (null, default)
  - "Always Auto-Approve" (true)
  - "Always Require Approval" (false)
- Updates `User.autoApproveRequests` field
- Shows current effective setting (considers global + per-user)
- Optimistic UI update

### User Request Flow
**When creating request (POST /api/requests):**
- System checks approval logic (see above)
- If awaiting approval → User sees status "Awaiting Approval" on request card
- If auto-approved → User sees status "Pending" and processing begins

### Request Status Badges
- **awaiting_approval** → Amber badge with warning icon
- **denied** → Red badge with X icon
- All other statuses → Existing badge colors

## Security

**Interactive Search Approval Enforcement:**
- All interactive search flows (request-with-torrent, select-torrent) check approval requirements
- If approval needed, torrent is stored in `selectedTorrent` field and request enters 'awaiting_approval' status
- Admin sees exact torrent user selected when reviewing approval
- Upon approval, admin approves THAT specific torrent (no re-search)

**Settings Change Protection:**
- `select-torrent` endpoint re-checks approval requirements based on CURRENT settings
- Prevents bypass: User with auto-approve enabled creates request → Admin disables auto-approve → User tries to download
- If settings changed, torrent is stored and request enters approval queue
- A `denied` request can't be revived by its user after their setting changes to auto-approve: `select-torrent` and `interactive-search` refuse a non-admin with 403 `RequestDenied` (#232)

**Notification Timing:**
- Automatic search: Notification sent immediately on request creation
- Interactive search (auto-approved): Notification sent when torrent selected and download starts
- Interactive search (approval needed): Pending notification sent immediately, approved notification sent on admin approval

## Database Schema

### User Table
```prisma
autoApproveRequests: Boolean (nullable, default null)
- null: Use global setting
- true: Always auto-approve
- false: Always require approval
```

### Request Table
```prisma
status: Enum (includes 'awaiting_approval', 'denied')
selectedTorrent: Json (nullable)
- Stores pre-selected torrent data from interactive search
- Set when approval needed, cleared after admin approval
- Contains: guid, title, size, seeders, indexer, downloadUrl, format, etc.
discordCards: Json (nullable, column discord_cards)
- Discord card references for requests made in Discord; NULL otherwise
```

### Configuration Table
```prisma
key: 'auto_approve_requests'
value: 'true' | 'false' (string)
```

## Fixed Issues ✅

**1. BookDate Requests Bypass Approval System**
- Issue: Requests created through BookDate (right swipe) bypassed approval system entirely
- Security Impact: Critical - allowed users to bypass admin approval controls
- Cause: BookDate swipe route created requests with hardcoded 'pending' status, no approval checks, no notifications
- Fix: Implemented full approval logic in BookDate swipe route (same as POST /api/requests)
  - Checks user.autoApproveRequests and global auto_approve_requests setting
  - Sets correct status ('awaiting_approval' or 'pending')
  - Sends appropriate notifications (request_pending_approval or request_approved)
  - Only triggers search job if auto-approved
- Files updated: `src/app/api/bookdate/swipe/route.ts:124-217`, `tests/api/bookdate.routes.test.ts:470-648`

**2. Interactive Search from My Requests said "already requested" (#281, #291)**
- Cause: `RequestCard` opened the details modal without the request id, so a pick went to `request-with-torrent` (create) and hit the duplicate check; ebook request routes were admin-only; `request-with-torrent` only recognised `downloaded`/`available` and never checked another user's open request
- Fix: `RequestCard` passes `requestId`/`requestedByUserId`/`requestType`; `requests/[id]/interactive-search-ebook` + `select-ebook` allow the owner; `request-with-torrent` replies per status (table above) and refuses a second open request for the same book
- Tests: `tests/api/request-with-torrent-existing-requests.routes.test.ts`, `tests/api/requests-pick-existing-request.routes.test.ts`

## Related
- [Admin Dashboard](../admin-dashboard.md) - Dashboard UI features
- [Database Schema](../backend/database.md) - User and Request tables
- [Settings Pages](../settings-pages.md) - Global settings management
- [BookDate Feature](../features/bookdate.md) - AI recommendations (Fixed Issues #9)

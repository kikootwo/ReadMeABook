# Setup Wizard

**Status:** ✅ Implemented

9-step wizard for first-time configuration with connection testing, validation, database persistence, BookDate AI setup, and automated initial job execution.

## Features

- 9 steps with progress indicator
- Connection testing for Plex, Prowlarr, qBittorrent
- Path validation with write permission checking
- Automated initial jobs (Audible refresh, Plex scan)
- Auto-enabling of scheduled jobs
- Dark mode support

## Steps

1. Welcome - Intro screen
2. Admin Account - Create admin user
3. Plex (or Audiobookshelf) - Server URL, auth, library selection, filesystem scan trigger toggle
4. Prowlarr - URL, API key, indexer selection with priorities (1-25), seeding time, RSS monitoring
5. Download Client - qBittorrent/Transmission config
6. Paths - Download + media directories with validation
7. BookDate - AI-powered recommendations config (OpenAI/Claude, optional)
8. Review - Summary of all configs
9. Finalize - Run initial Audible refresh + Plex scan, enable scheduled jobs

## API Endpoints

**POST /api/setup/test-plex**
- Tests Plex connection, returns libraries if successful

**POST /api/setup/test-prowlarr**
- Tests connection, returns indexer details (id, name, protocol)
- User selects indexers and assigns priorities

**POST /api/setup/test-download-client**
- Tests qBittorrent/Transmission, returns client version

**POST /api/setup/test-abs** (also used by Settings > Library)
- Body `{serverUrl, apiToken}` (masked/empty token reuses the saved one for the saved URL) → `{success, libraries}`
- Fetch errors → 500 `{error}` from `describeFetchError` (`src/lib/utils/fetch-error.ts`): "Could not reach Audiobookshelf at host:port: reason (CODE)"

**POST /api/setup/complete**
- Saves all config to database
- Creates admin user account
- Enables auto jobs (Plex scan, Audible refresh), then registers their repeating schedules at once via `getSchedulerService().enableJob(id)` (the admin jobs page path; same repeat key, so a repeat or the next app start adds no copy). A scheduling failure only warns (`Could not schedule job "<name>"; a restart schedules it`); setup still succeeds (#583)
- Marks setup as complete
- Returns JWT tokens for auto-login

## State Interface

```typescript
interface SetupState {
  currentStep: number;
  plexUrl: string;
  plexToken: string;
  plexLibraryId: string;
  prowlarrUrl: string;
  prowlarrApiKey: string;
  prowlarrIndexers: Array<{id: number, name: string, protocol: string, priority: number, seedingTimeMinutes?: number, removeAfterProcessing?: boolean, rssEnabled: boolean}>;
  downloadClient: 'qbittorrent' | 'transmission';
  downloadClientUrl: string;
  downloadClientUsername: string;
  downloadClientPassword: string;
  downloadDir: string;
  mediaDir: string;
  validated: {plex: boolean, prowlarr: boolean, downloadClient: boolean, paths: boolean};
}
```

## Validation

**Plex:** Valid URL, non-empty token, connection succeeds, library available
**Prowlarr:** Valid URL, non-empty API key, connection succeeds, ≥1 indexer selected with priority 1-25, seedingTimeMinutes ≥0, rssEnabled boolean (RSS timing defaults to 15min, configurable in scheduled jobs)
**Download Client:** Valid URL, credentials required, connection succeeds
**Paths:** Absolute paths, writable

## OIDC-Only Setup Flow

**When using OIDC authentication without creating a local admin:**

1. Setup wizard completes without creating admin user
2. FinalizeStep detects no access token (OIDC-only mode)
3. Shows message: jobs will run on first login
4. User completes setup → redirected to /login
5. User logs in via OIDC → first user becomes admin
6. Initial jobs (Audible refresh + Library scan) trigger automatically in background
7. User redirected to /setup/initializing page → shows real-time job progress
8. Jobs complete → user clicks "Go to Homepage" → fully initialized app

**User Experience:**
- FinalizeStep: Clear instructions about first login
- First OIDC login: Automatic redirect to initializing page
- Initializing page: Real-time job status with progress indicators
- Subsequent logins: Normal login flow (no initializing page)

**Implementation:**
- `setup/page.tsx`: Passes `hasAdminTokens` prop to FinalizeStep, clears localStorage to remove stale tokens
- `FinalizeStep.tsx`: Uses prop (not localStorage) to detect mode, shows appropriate UI
- `OIDCAuthProvider.ts`:
  - Triggers initial jobs on first user creation
  - Returns `isFirstLogin: true` flag in AuthResult
- `api/auth/oidc/callback/route.ts`:
  - Checks `isFirstLogin` flag
  - Redirects to `/setup/initializing` for first login
  - Normal redirect for subsequent logins
- `setup/initializing/page.tsx`:
  - Reads auth data from URL hash
  - Polls job status every 2s (10 min limit per job)
  - Shows real-time progress
  - Auto-enables "Go to Homepage" when complete
- `system.initial_jobs_run` config flag prevents duplicate runs
- Job polling (FinalizeStep + initializing page): `useJobPoller()` (`src/app/setup/lib/job-poller.ts`)
  - One status request at a time every 2s; each request is abandoned after min(time left, 30s) and retried, so a hung request cannot outlast the job's time limit
  - `runJobs` takes one poller (`session()`) for the whole run and sends every request through `session.fetch` (aborted on unmount); it checks `throwIfCancelled()` at the top of each job and before reporting an error
  - On unmount: timers cleared, in-flight requests aborted, waiting callers get `PollCancelledError` and stop with no further requests (no next trigger POST) or state updates

## Fixed Issues ✅

**1. Plex Server Info Parsing**
- Issue: "Connected to undefined undefined"
- Cause: XML parsing not extracting `MediaContainer.$` attributes
- Fix: Proper XML attribute parsing with fallbacks

**2. Auth Requirement**
- Issue: Setup completion endpoint required auth before user login
- Fix: Removed auth requirement from `/api/setup/complete`

**3. Plex Token Hint**
- Issue: Incorrect path shown for finding token
- Fix: Link to official Plex documentation

**4. Prowlarr Indexer Selection**
- Feature: Added UI for selecting indexers with priorities (1-25)
- Auto-selects all with default priority 10
- Saves to database as JSON

**4b. Newznab server on the Prowlarr step (#635)**
- One hint under the URL helper text (`NEWZNAB_HINT`); labels stay Prowlarr
- Fetch Indexers: `serverType: 'newznab'` shows "Newznab server detected (Usenet only)" and lists its one indexer (id 1); each added entry keeps the type it came from (`serverType`, dropped by `toSavedIndexerConfig` on `setup/complete`), so a fetch of the other type removes it in both directions, also after Next and Back (amber type-changed note); a Newznab fetch also drops entries that are not its indexer (id + name), with the plain note "Indexers from the previous server were removed; add indexers again from the list above." The detected line and notes show only for the URL and key the fetch used; a note goes once indexers are added again
- `setup/complete` detects and stores the type server-side (no client field); no answer → 502 `{success:false, error}` ("The indexer server did not answer. Check that it is running, then try again."), shown on the Review step, which stays open for a retry (`page.tsx` reads `error`, then `message`)

**5. Initial Job Execution**
- Feature: Added FinalizeStep (step 9)
- **Normal mode (with admin):** Runs jobs during setup
- **OIDC-only mode:** Jobs run on first OIDC login
- Polls job status every 2s until actual completion
- Shows real-time execution status (pending → running → completed/failed)
- Prevents navigation until all jobs complete
- Uses `/api/admin/job-status/:id` endpoint for status polling

**6. OIDC-Only Setup Support**
- Issue: Initial jobs failed with "Authentication required" or "Failed to fetch job configuration"
- Root causes:
  - No admin user created during setup (OIDC-only), no auth token available
  - Stale tokens in localStorage from previous tests caused false-positive detection
- Fix: Proper architectural solution
  - Setup wizard passes `hasAdminTokens` prop to FinalizeStep (explicit mode detection)
  - Setup wizard clears localStorage before storing new tokens (removes stale data)
  - FinalizeStep uses prop instead of checking localStorage (avoids stale token issues)
  - OIDC-only mode redirects to /login after setup completion
- Jobs automatically trigger on first OIDC login (first user becomes admin)
- Background execution doesn't block authentication flow

**7. Initializing Page Job Detection**
- Issue: "Job did not start" error on initializing page while jobs running
- Root cause: `lastRunJobId` field missing from ScheduledJob schema
  - `triggerJobNow()` returned Bull job ID but never stored it
  - Initializing page couldn't find running jobs
- Fix: Database schema update + scheduler service update
  - Added `lastRunJobId` field to ScheduledJob model
  - Updated `triggerJobNow()` to store Bull job ID in database
  - Migration: `20251221072639_add_last_run_job_id_to_scheduled_jobs`
- Initializing page now successfully finds and polls running jobs

**8. Audiobookshelf test said only "fetch failed" (#221)**
- Cause: route returned Node fetch's `error.message`; the reason (DNS, refused, timeout, TLS) is on `error.cause` and was never logged
- Fix: `describeFetchError` / `fetchErrorDetails` (`src/lib/utils/fetch-error.ts`) in `setup/test-abs` and `admin/settings/audiobookshelf/libraries`: reason names cause code + host:port (never path, query, headers or token); cause chain logged, scrubbed. Header-validation errors (token with a line break) are never echoed, since they quote the token
- URL ending in `/api` → 404 plus "Remove it and use <base>"; non-JSON answer → 400 "Invalid response..."
- Fetch-blocked ports (e.g. 1) → blocked-port reason instead of undici's bare "bad port"

## Related Files

- `/src/app/setup/` - Wizard components
- `/src/app/setup/initializing/` - First login initialization page (OIDC-only)
- `/src/app/api/setup/` - API routes
- `/src/lib/services/auth/OIDCAuthProvider.ts` - OIDC auth + first login detection
- `/src/lib/services/auth/IAuthProvider.ts` - Auth interfaces (includes isFirstLogin flag)

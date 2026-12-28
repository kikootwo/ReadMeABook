# Frontend Components

**Status:** ⏳ In Development

React components for ReadMeABook UI built with Next.js 14+, TypeScript, and Tailwind CSS.

## Structure

```
src/app/
├── (auth)/login/
├── (user)/page.tsx, search/, requests/, profile/
├── (admin)/admin/
└── setup/

src/components/
├── audiobooks/    # Audiobook display
├── requests/      # Request cards, status
├── layout/        # Header, nav, footer
└── ui/            # Reusable primitives
```

## Key Components

**Layout**
- **Header** ✅ - Top nav, search input, user menu with "Change Password" option (local users only), theme switch (System / Light / Dark, see [Theme Switch](#theme-switch)), logout
- **Sidebar** - Admin side nav
- **Footer** - Version, links
- **VersionBadge** - `src/components/ui/VersionBadge.tsx`: version + amber update dot (checks GitHub's package.json, 6 h). `compactAtLg`: from 1024 to 1279 px only the update dot (no update: hidden there); the header uses it.

**Audiobooks**
- **AudiobookCard** ✅ - Cover, title, author, narrator, duration, request button, clickable to open details modal. Shows "Requested by [username]" when someone else has requested the book, "Requested" when current user has requested it
- **BookCover** ✅ - `src/components/audiobooks/BookCover.tsx`: cover image (placeholder on error, own state), aspect (square covers pref), status dot (`tone`: emerald/amber pulse/blue/red; ring for emerald/amber; hides on hover unless `dotHidesOnHover=false`), `overlay` slot (before the dot) and `children` (badges, after). Used by AudiobookCard (DOM pinned by `tests/components/audiobooks/AudiobookCard.render-equality.test.tsx`) and LibraryCard
- **AudiobookGrid** - Responsive grid (1/2/3/4 cols); exports `getGridClasses(cardSize)` and `SkeletonCard` (reused by the Library grid); optional `emptyAction` node under `emptyMessage`
- **SeriesSearchError** ✅ - `src/components/series/SeriesSearchError.tsx`: `/series` page panel in place of the grid when a search fails with no results to show (`error && !isLoading && !hasData`). `role="alert"`; 502 → "Couldn't get results from Audible" + "Audible didn't return series results. Try again in a moment.", other errors → "Series search failed"; Try again button (≥44 px) reruns the search, and focus returns to it after a failed retry (`focusRetry`, once per click; `onRetryFocused` clears it, and so does editing the query, so a cached error never pulls focus from the search box). See [integrations/audible-series-search.md](../integrations/audible-series-search.md)
- **Preferred language (#227)** — [per-request language picker](../phase3/release-language.md) inside the details popup only. `useAudiobookDetailsState` resets it on close or a book change. `AudiobookDetailsContent` shows catalog metadata. Quick Request always uses the default. `useRequests` re-exports the interactive hooks in `useTorrentRequests` and `useEbookRequests`.
- **Interactive search from details or issue replacement** — Render `InteractiveTorrentSearchModal` directly. It creates its own portal and backdrop. An extra full-screen wrapper can intercept clicks above the dialog, even when Escape still works.
- **AudiobookDetailsModal** ✅ - Full-screen modal with comprehensive metadata (description, genres, rating, release date, narrator, language, format, publisher, request functionality). Shows requesting user's name when applicable. Scroll area (`flex flex-col`) holds a `flex flex-col min-h-0` content column; bottom padding is an `after:` spacer so it survives when the column is shrunk. Summary rendered by **BookSummary**. Optional `libraryAsin` (#325, from RequestCard and the admin View details): when it differs from `asin`, the details show that edition (`useLibraryEdition`) with **RequestedEditionLine** (`src/components/audiobooks/RequestedEditionLine.tsx`) naming the requested one, or "Your library holds a different edition (ASIN Y)" when Y's lookup fails; every action keeps `asin`. See [file-hash-matching.md](../fixes/file-hash-matching.md#delivered-requests-follow-the-library-asin-325a)
- **Book status (card + details modal, #298)** - One mapping, `bookDisplayState(isAvailable, requestStatus)` (`src/lib/constants/request-statuses.ts`): available / downloaded / processing (spinner: downloading, processing, awaiting_import) / pending / denied. `downloaded` wins over `isAvailable` (My Requests passes it for downloaded) and reads "Downloaded" (`statusLabel`), green, no spinner, never "Processing" or "In Your Library"
- **BookSummary** ✅ - `src/components/audiobooks/BookSummary.tsx`. Summary h3 + capped scroll box, returned as a fragment (both are flex items of the modal content column). Wrapper owns the cap via `--summary-cap`: 38dvh by default, 15rem at `[@media(min-width:640px)_and_(min-height:500px)]`; `max-h-(--summary-cap)`. Phones and landscape phones (below that query): `shrink-0`, fixed 38dvh box, sheet scrolls. At/above it: box absorbs leftover height: wrapper `shrink basis-[content] h-24` → height between min(6rem, natural) and 15rem (CSS only: auto min size = min(content, specified h-24)); 1440x900 default modal has 0 outer overflow. Text over the cap by ≤12px: inline `maxHeight: calc(var(--summary-cap) + 12px)` (shown whole; decided against the cap, not the current height, so no flip-flop). Overflowing only: `overflow-y-auto` (else `overflow-y-hidden`), `role=region`, `aria-labelledby` heading ("Summary"), `tabIndex=0`, bottom fade `h-6` + "more" chevron button while more text below, top fade `h-4` once scrolled; fades and chevron inset by scrollbar width. Chevron: `type=button tabIndex=-1 aria-hidden` (pointer only; keyboard/SR use the region), `absolute -bottom-2` (disc top = bottom fade top, so it only covers faded text; hangs 8px below the box, inside the next section mt-6), `right: scrollbarWidth + 4`, click → `scrollBy(max(clientHeight - 40, 24))` (40 = both fades, so the cut-off line lands clear of the top fade), smooth unless reduced motion; mousedown does not take focus. Focused box that stops overflowing keeps region/tab stop until blur (focus never drops to body). Focus ring `focus-visible:outline-offset-4`. Short text: natural height, no region/tab stop/fades/chevron. `overscroll-y-auto` on every pointer (swipe/wheel at the end chains to the modal; modal scroll area is `overscroll-contain` + body lock, so the page never moves). `<p>` is `whitespace-pre-wrap break-words`, box `overflow-x-hidden`. Modal passes `description.trim()` (computed once); whitespace-only → no section

**Requests**
- **ExplicitCheckbox / RequestExplicitControl** ✅ (`src/components/requests/ExplicitCheckbox.tsx`, #542) - 44 px "Explicit" checkbox. A non-admin's tick opens a `ConfirmModal` first; checked + non-admin → disabled with the visible line "Only an admin can remove this" (`locked` overrides it: the details modal locks only for a request already marked, where an admin reads "A re-request keeps the mark"). Drawn by hand (`appearance-none`) so a locked mark keeps its rose tick. `RequestExplicitControl` saves through `useSetExplicit` (`src/lib/hooks/useExplicitMark.ts`, PUT `/api/requests/:id/explicit`, revalidates the plain request keys) and toasts the response message; `onSaved` (RequestCard `onChanged`) reloads My Requests' infinite list. Mounted in the details modal (above the action buttons; value sent with the request, or saved before select-torrent when Interactive Search advances an existing request), RequestCard's action row, and as **ExplicitMenuItem** (`src/app/admin/components/ExplicitMenuItem.tsx`) in the admin request actions menu, with an "Explicit" pill in RecentRequestsTable. Audiobookshelf mode only (`useIsAudiobookshelf`), audiobook requests, hidden on denied. See [explicit-flag.md](../features/explicit-flag.md)
- **RequestCard** ✅ (#625) - Cover (2:3 `w-16 sm:w-24`; square `w-24 sm:w-36`, the same height; `sizes` 96px/144px; opens the details modal when the book has an ASIN: the library's edition from the API, #325a; the modal opens on `audibleAsin` with `libraryAsin`, #325) beside `RequestCardHeader`. Under the cover, full width: progress bar, the failed request's error toggle, then the date + actions row (`pt-3 border-t`, card `pb-3`; "Completed/Requested <when>", relative phrases lowercase: "just now", "5m ago", "yesterday", else "Mon D, YYYY"; actions `ml-auto flex-wrap justify-end`: Explicit control, Cancel/Withdraw). Note line: "Releases <Mon DD, YYYY>" (awaiting_release + `releaseDate`, UTC), processing phase, or "Setting up..." (active, 0%, no bar). No "Active" note beside a bar. Used by My Requests and the Profile page (`showActions={false}`)
- **RequestCardHeader** ✅ - `src/components/requests/RequestCardHeader.tsx`. Grid `grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1`: title (`line-clamp-3 sm:line-clamp-2`, `title` = full title); pills (StatusBadge + EbookPill / AccessRequestPill, labels at every width) on their own row under the title below `sm`, top right from `sm`; then the credits block: authors (`font-medium gray-700`/dark `gray-200`) and details line ("Narrated by …" · year · `seriesLine`; missing parts left out, no line when empty; `gray-600`/`gray-300`; the narrators wrap as text, year and series are each an `inline-block max-w-full` piece (`data-testid="request-book-detail-piece"`), each piece but the last carries a no-break space and "·", so the line breaks only after a dot and a piece wraps inside itself only when longer than the line), note, description (whitespace collapsed, `gray-500`/`gray-400`, `hidden sm:line-clamp-2`, `md:line-clamp-3` without a note). Every line wraps; only a summarized authors line is one line, its names `truncate` and " and N more" a `flex-shrink-0` span (never cut; the narrators' count is a `whitespace-nowrap` span in the wrapping details line). A summary renders twice: `credits-short` (`summary.short`, one name, `sm:hidden`) and `credits-full` (two names, `hidden sm:flex`/`sm:inline`). Credits disclosure: one chevron `<button>` in its own column right of the credits block (`self-center`; `aria-expanded`, `aria-controls` = authors + details lines, "Show/Hide full credits"; `gray-500`/dark `gray-400`; glyph `w-3` below `sm`, `w-4` from `sm`; 40 px target below `sm` (`-mr-2`: 4 px inside the card's edge, so the focus ring shows whole), 32 px from `sm`, negative margins keep the layout) shown only when the authors or narrators summary hides credits (`hidden > 0`); expanded shows the stored `author` / `narrator` strings as they are, wrapped. The text itself is not a control. `requestCardBook(audiobook, type)`: an ebook request shows no narrator (the request points at the audiobook's record); a card that follows another library edition (`libraryAsin` set) leaves out the requested edition's year, series and description
- **credits.ts** ✅ - `src/lib/utils/credits.ts`: `splitCredits` (comma parts; "Jr./Sr./II-IV/PhD/MD" stay with the name before) and `summarizeCredits(value)` → `{text, names, more, hidden, short: {text, names, more, hidden}}` (`text` = `names` + `more`): with 3+ credits, up to 2 credits without a " - role", every other credit (roles included) counted as `more` = " and N more"; `short` = the same with one name (phones), summarizing exactly when the main line does. Stored string as it is when there are 1 or 2 credits (two parts may be one "Last, First" name: "Le Guin, Ursula K."), every credit has a role, or any name part has no space ("Smith, John", "Acme, Inc."). The DB has only `author String` / `narrator String?`
- **series-part.ts** ✅ - `src/lib/utils/series-part.ts`: `seriesPartLabel` (bare number `^d+([.,]d+)?$` → "Book N", else as stored) and `seriesLine(series, part, sep = ', ')`. Used by RequestCardHeader, AudiobookDetailsModal and LibraryDetail (`' · '`). Display only: volume matching keeps `normalizePosition` (series-volume.ts)
- **EbookPill / ExplicitPill / AccessRequestPill** ✅ - `src/components/requests/EbookPill.tsx`: orange "Ebook" pill with a book icon (RequestCard, approval cards); rose "Explicit" pill (#542; RecentRequestsTable, approval cards); teal "Access request" pill (#624; plain span, no tooltip, `whitespace-nowrap flex-shrink-0`, label at every width) on a row with `accessRequest: true` (audiobook only): RequestCard badges after Ebook, ApprovalCardBook title row (its own row under the title at every width: slot `order-last basis-full`, title row `flex-wrap` on access rows only), RecentRequestsTable beside Explicit. Field absent → markup unchanged
- **LibraryAccessButton** ✅ - `src/components/audiobooks/LibraryAccessButton.tsx` (#624, requester tags): details modal main action when `status.type === 'available'`. `libraryAccess` (search JSON, set only for a card whose own ASIN is in the library while Audiobookshelf requester tags are on): `request` → "Request Audiobook" (POST /api/requests; `accessAfterRequest(created)` reads `created.accessRequest`: an access request with `status: available` → state cleared + toast "Access granted", one waiting → `requested` + "Access requested"; no `accessRequest: true` (the book left the library in between, the server made an ordinary request) → `'ordinary'`: toast "Request created!", the card and modal show the ordinary requested state (card: `isAvailable` false + `pending`); modal closes after 1.5 s like a request); `requested` → disabled "Access Requested" (blue); `denied` → disabled "Access Denied" (red); absent → main's disabled "In Your Library" markup. No Explicit box for an access request. While `libraryAccess` is set the card and modal look like main's for a book in the same request state: the modal shows no "In Your Library" badge, no "Download files" (interface only; the download routes are unchanged), no Report Issue, no "Issue Reported" badge (#659), no Grab Ebook / Search Ebook Sources and no cover ring (`libraryAccessRing` → `''`); the card tone (`libraryAccessTone`) is none for `request`, blue for `requested`, red for `denied` (no emerald). `libraryAccessOverlay(access)` gives AudiobookCard's hover overlay the same states (absent/`request` → main's emerald "In Your Library"); AudiobookCard shows Request only when `isAvailable` + `libraryAccess === 'request'` (`localAccess` state, passed to the modal with `onLibraryAccessChange`)
- **Access request rows: nothing that starts work** - every search, download, ebook and import route answers 409 for an access request (the Explicit route 403), so `accessRequest: true` hides the dashboard approval card's Search (`ApprovalActionButtons.onSearch` absent, also in its details modal), RequestActionsDropdown's Manual Search / Interactive Search / Adjust Search Terms / Add Torrent / Retry Download / Grab Ebook / Interactive Search Ebook / Mark explicit, the details modal's Interactive Search and Manual Import (`accessRequest` prop; passed by RequestCard, RecentRequestsTable, the approval card) and RequestCard's Explicit control. Other rows unchanged
- **DeleteRequestMessage** ✅ - `src/app/admin/components/DeleteRequestMessage.tsx`: RecentRequestsTable delete confirm text. Access request row: "This removes the access request only. The book stays in the library." (no file-deletion line); `deleteResultToast(answer)` picks the toast from the server's answer alone: `filesKeptReason === ACCESS_REQUEST_KEPT_REASON` (`src/lib/constants/access-request.ts`) → success "Access request deleted. The book stays in the library." (screen only; the API message is unchanged); any other reason, or `folderKept`, → the 10 s warning; else "Request deleted successfully". Other rows: the existing text
- **StatusBadge** - Exports `statusLabel(status, progress?)` (the badge text, also used by Library cards). Optional `color` replaces the status's colour classes, never its label (the Library detail passes its status group's colour). Color-coded status (pending=yellow, awaiting_search=yellow, searching=blue, downloading=purple, downloaded=green, processing=orange, awaiting_import=orange, available=green, completed=green, failed=red, warn=orange, cancelled=gray, awaiting_approval=yellow, awaiting_release=teal "Awaiting Release", denied=red). Shows "Initializing..." when downloading with 0% progress (fetching torrent info), "Downloading" when progress > 0%
- **ProgressBar** - Animated fill with percentage
- **InteractiveTorrentSearchModal** ✅ - Responsive table of ranked torrent results, uses ConfirmModal for downloads, hides columns on smaller screens (size on mobile, seeds on tablet, indexer on desktop). Titles render verbatim; bracketed tags (e.g. `[German]`, `[Unabridged]`) parsed via `extractTitleTags` render as slate chips in the metadata row (de-duped vs `displayFormat`); an explicit chevron-disclosure button toggles per-`guid` expand only when the title is truncated (via `useIsTruncated`), state resets on close
- Active indicator (searching/downloading): "Setting up..." with spinner when progress = 0% (no bar yet); once progress > 0% the bar alone shows it
- Processing (#216, `requestPhase`): pulsing dot + "Organizing files" (progress 100, no bar), or "Merging chapters" + the "Progress N%" orange bar (progress 0-99, 0% included, never "Setting up..."). Bar track is `role="progressbar"` (`aria-label="Progress"`, `aria-valuenow`). Downloaded and other statuses unchanged. Admin table: muted line under the badge (`requestPhaseText`). See [chapter-merging.md](../features/chapter-merging.md#merge-progress-216)

**Forms**
- **SearchBar** - Debounced input with suggestions
- **SearchFilterPanel** ✅ - `src/components/search/SearchFilterPanel.tsx`: `/search` "Filters" disclosure under the search box. Chevron text button (`aria-expanded`, `aria-controls`, 44 px, gray-700/gray-300 medium, 16 px chevron), collapsed unless a filter has a value when it mounts. Collapsed with filters set: the toggle reads `Filters · author "Paolini"` (accent colour; order title, author, narrator; values cut with … past 24 chars) and its accessible name `Filters, 1 active: author Paolini`. Panel holds labelled Title / Author / Narrator inputs (`maxLength` 200), a "Clear filters" text button only while a filter has a value (focus moves to Title after it), and the muted line "Audible applies these filters, so matches can be loose." See **Search Page** under Pages Implemented
- **Button** - Variants (primary/secondary/outline/ghost/danger), sizes (sm/md/lg), loading state
- **Input** - Label, error display, validation, icons
- **Select** - Custom styling, search/filter
- **Modal** ✅ - Dialog overlay with dimmed backdrop (`bg-black/50`: Tailwind v4 has no `*-opacity-<n>` utilities, use the slash form; `tests/components/tailwind-opacity-utilities.test.ts` guards `src`), sizes (sm/md/lg/xl/full), ESC to close, body scroll lock (opened over a dialog that already locks the page, it leaves that lock on close)
- **ConfirmModal** ✅ - Confirmation dialog with customizable title, message (string or node), buttons, loading state, `confirmDisabled`, and variant (primary/danger)
- **WatchModeChoice** ✅ - `src/components/ui/WatchModeChoice.tsx`: fieldset radio group "Entire catalog / New releases only" for watched authors/series (Watch dialog, Profile Change dialog); backlog note on New → Entire. See [features/watched-lists.md](../features/watched-lists.md)
- **WatchModeControl** ✅ - `src/components/profile/WatchModeControl.tsx`: watched card mode line (cutoff shown as its UTC day) + bordered Change button → dialog (Save disabled until changed, PATCH; a failed Save shows a `role="alert"` message)
- **ChangePasswordModal** ✅ - Password change form for local users. Three fields (current, new, confirm), real-time validation, success/error states, auto-closes on success. Only accessible to users with `authProvider='local'`
- **Pagination** ✅ - Traditional page navigation with prev/next buttons, smart ellipsis (shows 1...4 5 6...10)
- **StickyPagination** ✅ - Minimal floating pill at bottom center with prev/next arrows, quick jump input, section label. Shows/hides based on section visibility (IntersectionObserver). Rounded-full design, backdrop blur, subtle shadow, auto-scroll on page change

**Library** (`src/components/library/`, see [features/library-view.md](../features/library-view.md#page-library))
- **LibraryView** (page body: query, list, detail snapshot), **LibraryStats**, **LibraryToolbar**, **ActiveChips**, **FacetList**, **FilterSheet**, **LibraryGrid** (author runs), **LibraryCard**, **LibraryEmptyState** (+ ScanNowButton, NotConfiguredNotice, LoadErrorBar), **LibraryDialog** (portal dialog shell, `z-[45]`, child-dialog pause), **LibraryDetail**, **LibraryActions**, **LibraryHistory**; pure helpers `card-display.ts`, `library-actions.ts`

**Auth**
- **ProtectedRoute** ✅ - Auth check, loading state, redirects, admin role support
- **LoginPage** ✅ - Full-screen design, floating covers, Plex OAuth popup

**Admin**
- **MetricCard** - Icon, label, value, trend
- **DataTable** - Sorting, filtering, pagination
- **BulkActionBar** ✅ - `src/app/admin/components/BulkActionBar.tsx`: requests table bulk bar fixed to the viewport bottom (count, Clear, Approve/Deny/Cancel/Delete with counts, confirm, progress with Stop, result with Details). With `SelectionCheckbox.tsx` (tri-state page header, row boxes, 44px label), `useRequestSelection.ts`, `useBulkRun.ts`. See [admin-features/bulk-request-actions.md](../admin-features/bulk-request-actions.md)
- **Chart** - Line/bar/pie

## Pages Implemented ✅

**Homepage** (`/`)
- Popular Audiobooks and New Releases sections with distinct visual separation
- Sticky section headers with rounded-2xl design matching section card aesthetic
- Gradient accent bars for each section (blue/purple for Popular, emerald/teal for New Releases)
- Headers use rounded cards (bg-white/90 dark:bg-gray-800/90) with backdrop blur
- Section content wrapped in semi-transparent rounded cards (bg-white/40 dark:bg-gray-800/40)
- Cohesive rounded design language throughout (rounded-2xl on headers and containers)
- Floating pagination pill at bottom center of viewport
- Minimal design: section label | ← | Page X of Y | →
- Quick jump input (type page number + Enter)
- Free-scroll tracking via IntersectionObserver (reports dominant section to parent)
- Controlled `activeIndex` lives on the home page; pill is observer-aware but parent-decided
- **Lock-to-section on Prev/Next/jump:** pill stays anchored to the paged section until the user generates a scroll input (`wheel`, `touchstart`, `ArrowUp/Down`, `PageUp/Down`, `Home`, `End`) or clicks another section's dot. 30s safety auto-release.
- **Fit-aware scroll:** if the section already fits below the sticky header, paging swaps cards in place (no scroll). Otherwise snaps the section top under the header with breathing room (8px top, 24px bottom). Target Y is clamped to `[0, maxScrollY]` so paging can never scroll the section out of the viewport.
- Dot click on a different section always scrolls (intentional navigation) and releases any active lock.
- Visibility: pill is shown anywhere on homepage main content; hidden only when the footer enters view. Stays visible over the CTA card gap between the last section and the footer.
- Rounded-full design with backdrop blur and subtle shadow
- Responsive grid layouts (1/2/3/4 cols)
- Enhanced CTA section with gradient background (blue-to-indigo)

**Search Page** (`/search`, `src/app/search/page.tsx`)
- Keyword box + **SearchFilterPanel**; the query and the filters debounce together (500 ms), trimmed filters only (`readSearchFilters`, `src/lib/utils/search-filters.ts`)
- Results show when the trimmed query or any filter is set; empty message names both: `No results found for "dune", author "Frank Herbert"` (`describeSearch`); with filters set it also offers "Clear filters" (`AudiobookGrid` `emptyAction`; focus moves to the search box)
- `useSearch(query, filters)` → `GET /api/audiobooks/search` ([integrations/audible.md](../integrations/audible.md#search-filters-title--author--narrator)); Load more, language-filter paging and Hide Available as before

**Library Page** (`/library`) - every library book and every request, cover grid, filters, author groups, detail with actions; see [features/library-view.md](../features/library-view.md#page-library)

**Requests Page** (`/requests`)
- Filter tabs: All, Active, Waiting, Completed, Failed, Cancelled
- Auto-refresh every 5s (SWR)
- Request counts per tab
- Cancel functionality
- Loading skeletons, empty states
- Waiting filter shows awaiting_search and awaiting_import statuses

**Profile Page** (`/profile`)
- User info card (avatar, username, email, role, Plex ID)
- Stats: Total/Active/Waiting/Completed/Failed/Cancelled requests
- Active downloads section
- Recent requests (last 5)
- Auto-refresh every 5s
- Waiting stat shows awaiting_search and awaiting_import statuses

## Component APIs

```typescript
interface AudiobookCardProps {
  audiobook: {asin, title, author, narrator?, coverArtUrl?, rating?, durationMinutes?, isRequested?, requestStatus?, requestedByUsername?};
  onRequest?: (asin: string) => void;
  isRequested?: boolean;
  requestStatus?: string;
  onRequestSuccess?: () => void;
}

interface AudiobookDetailsModalProps {
  asin: string;
  isOpen: boolean;
  onClose: () => void;
  onRequestSuccess?: () => void;
  onStatusChange?: (newStatus: string) => void;
  onIgnoreChange?: (isIgnored: boolean) => void;
  isRequested?: boolean;
  requestStatus?: string | null;
  isAvailable?: boolean;
  requestedByUsername?: string | null;
  requestId?: string | null; // Request behind the card; Interactive Search picks for it (select-torrent / select-ebook) when own or admin and status is advanceable (`ADVANCEABLE_FROM_INTERACTIVE_SEARCH` / `EBOOK_ADVANCEABLE_FROM_INTERACTIVE_SEARCH`, `src/lib/constants/request-statuses.ts`)
  requestedByUserId?: string | null; // Owner of requestId
  requestType?: 'audiobook' | 'ebook'; // 'ebook' → Interactive Search searches ebook sources (with requestId when pending/failed/awaiting_search, else by ASIN)
  hideRequestActions?: boolean; // Hides sticky action bar for read-only contexts (BookDate, ShelvesSection)
  hasReportedIssue?: boolean;
  plexGuid?: string | null; // Library item the card links to (AudiobookCard); Report Issue sends it, so a card owned through another edition reports against that item (#639)
  aiReason?: string | null;
  adminActions?: React.ReactNode; // Optional admin buttons (Approve/Search/Deny) rendered as second row in action bar
  libraryAccess?: 'request' | 'requested' | 'denied' | null; // Search cards, book in the library, requester tags on (#624): LibraryAccessButton state
  onLibraryAccessChange?: (outcome: 'request' | 'requested' | 'denied' | null | 'ordinary') => void; // After Request (card updates its overlay; 'ordinary' = the server made an ordinary request)
}

interface BookSummaryProps {
  text: string; // already trimmed; paragraphs kept via whitespace-pre-wrap
}

interface RequestCardProps {
  request: {id, type?, userId?, status, progress, audiobook: {title, author, narrator?, year?, series?, seriesPart?, description?, coverArtUrl?, audibleAsin?}, createdAt, updatedAt};
  // Passes id, userId and type to AudiobookDetailsModal so a My Requests pick goes to this request (#281)
  showActions?: boolean;
}

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl' | 'full';
  showCloseButton?: boolean;
}

interface InteractiveTorrentSearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  requestId: string;
  audiobook: {title: string, author: string};
  onSuccess?: (outcome?: {needsApproval?: boolean}) => void; // ebook picks pass needsApproval; details modal toasts "submitted for approval"
  beforeSelect?: () => Promise<void>; // before select-torrent on an existing request; a throw stops the pick and shows its message (#542)
}

interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string | React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  isLoading?: boolean;
  confirmDisabled?: boolean; // disables Confirm (e.g. nothing changed)
  variant?: 'danger' | 'primary';
  secondaryText?: string; // optional third button between Cancel and Confirm
  onSecondary?: () => void;
}

interface PaginationProps {
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  className?: string;
}

interface StickyPaginationProps {
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  sectionRef: React.RefObject<HTMLElement | null>;
  label: string;
}

interface UnifiedPaginationProps {
  sections: PaginationSection[];
  footerRef?: React.RefObject<HTMLElement | null>;
  activeIndex: number;                              // controlled by parent
  onDominantSectionChange: (idx: number) => void;   // observer guess; parent decides
}
```

## Custom Hooks

- **useAuth** - `{user, login, logout, isLoading}`
- **useAudiobooks** - `{audiobooks, isLoading, error, totalPages, hasMore}`
- **useSearch** ✅ - `(query, filters = {})` → `{results, totalResults, hasMore, isLoading, isLoadingMore, loadMore, filterLanguage, hiddenCount}`; one query string (`searchQueryString`: `q` when non-empty + trimmed filters) keys every page and resets to page 1 when it changes; empty → no request
- **useAudiobookDetails** ✅ - `(asin, { retryOnError? })` → `{audiobook, isLoading, error}` - Fetches individual audiobook by ASIN; `retryOnError: false` turns off SWR's retry after an error (default on)
- **useRequest** - `{createRequest, cancelRequest, isLoading}`
- **useThemeChoice** ✅ - `ThemeChoice` applied to `<html>` (`'system' | 'light' | 'dark'`), live; see [Theme Switch](#theme-switch)
- **useLibraryQuery** ✅ - `/library` URL state: `{query, input, setInput, toggleStatus/Source/RequestedBy, setRequestedBy, setSort, setGroup, clearFacet, clearSearch, clearAll}`; `parseLibraryQuery`, `libraryQueryString`
- **useLibrary** ✅ - `/library` list (`useSWRInfinite`) + live overlay + settle revalidation; `libraryListKey`, `applyLive`, `LIVE_KEY`
- **useLibraryRequestDetail** ✅ - request history for the Library detail (whitelisted by `pickRequestHistory`), polled only while live
- **useSeriesSearch** ✅ - `{series, isLoading, hasData, error, retry}`: trimmed query (no request when blank), no automatic retry on error, `error.status` from `fetchJSON`, `retry` = `mutate()`

## Styling

**Tailwind Patterns:**
- Container: `container mx-auto px-4 py-8 max-w-7xl`
- Card: `bg-white dark:bg-gray-800 rounded-lg shadow-md p-6`
- Button: `bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md`
- Grid: `grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6`

**Dark Mode:** Use `dark:` variant (it follows the theme choice below; never hard-code dark colours or read `prefers-color-scheme` in JS)

## Theme Switch

**Status:** ✅ System / Light / Dark per browser (#557), System by default (= device setting, the behaviour before the switch)

- **Control:** `ThemeSwitch` (`src/components/layout/ThemeSwitch.tsx`) in the header user menu (between Change Password and Logout; the avatar menu is also the 375 px menu). `role="radiogroup"` "Theme" of three `<button role="radio">` (System `ComputerDesktopIcon`, Light `SunIcon`, Dark `MoonIcon`); one tab stop (selected), Arrow keys / Home / End move + select, click selects. Applies at once; menu stays open
- **Constants:** `src/lib/constants/theme.ts`: `THEME_STORAGE_KEY='theme'` (localStorage), `THEME_ATTRIBUTE='data-theme'` (on `<html>`), `THEME_CHOICES=['system','light','dark']`, `DEFAULT_THEME_CHOICE='system'`. System = nothing stored, no attribute
- **Helpers:** `src/lib/utils/theme.ts`: `THEME_INIT_SCRIPT`, `parseThemeChoice` (unknown → system), `applyThemeChoice` (attribute + storage; storage errors ignored), `readAppliedThemeChoice` (from `<html>`), `subscribeToThemeChoice` (MutationObserver). Hook `useThemeChoice()` (`useSyncExternalStore`, server snapshot system)
- **No flash:** `src/app/layout.tsx` renders `THEME_INIT_SCRIPT` inline in `<head>` (before CSS/body) + `suppressHydrationWarning` on `<html>`. Script: stored `light`/`dark` → `data-theme`, anything else or blocked storage → none (System). Also re-applies on a `storage` event (another tab; key or `clear()`)
- **CSS (`src/app/globals.css`):** `@custom-variant dark` = `[data-theme=dark]` (and descendants) OR (`prefers-color-scheme: dark` AND not under `[data-theme=light]`). `:root` `--background`/`--foreground` + `color-scheme` follow the same rule (`color-scheme` makes native controls/scrollbars match). Specificity unchanged (`:where`). System needs no JS: live device changes apply through the media query
- **Tests:** `tests/components/theme-variant.test.ts` compiles the real `globals.css` and checks choice x device for `dark:` and `:root`; `tests/lib/utils/theme.test.ts` (init script: missing/invalid/blocked storage, storage event); `tests/components/layout/ThemeSwitch.test.tsx`; e2e `e2e/specs/regressions/557-theme-switch.spec.ts` (colour-scheme emulation, reload, first parse, live change)
- **Ignores the choice:** anything styled without `dark:` (hard-coded colours, inline styles, images) looks the same in every mode

## Fixed Issues

- **#671 Header user menu stayed open** (`src/components/layout/Header.tsx`): it closed only from its own items and the avatar button. Now, while open, a `mousedown` outside both the portaled menu (`dropdownRef`) and the avatar button's wrapper (`containerRef`, counted as inside so the button still toggles it shut) closes it; Escape closes it and focuses the avatar button. Listeners exist only while open. A theme pick inside the menu keeps it open. Tests: `tests/components/layout/Header.user-menu.test.tsx`; e2e `e2e/specs/regressions/671-header-user-menu.spec.ts`

## Responsive Breakpoints

- Mobile: <768px (1 col)
- Tablet: 768-1024px (2 cols)
- Desktop: 1024-1280px (3 cols)
- Large: >1280px (4 cols)

## Tech Stack

- Next.js 14+ App Router
- React 19
- Tailwind CSS 4
- Heroicons/Lucide React
- React Hook Form + Zod
- SWR (data fetching)
- date-fns (formatting)

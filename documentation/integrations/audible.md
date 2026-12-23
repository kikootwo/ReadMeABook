# Audible Integration

**Status:** Implemented | Hybrid — curated HTML for discovery refresh + Audible JSON catalog API for user-facing real-time (incl. series search) + Audnexus for per-ASIN details

## Overview

Audiobook metadata for discovery, search, and detail pages. Split by access pattern:

- **Nightly discovery refresh** (popular / new releases / category lists) — scraped from Audible's **curated HTML storefronts** (`www.audible.<tld>/adblbestsellers`, `/newreleases`, `/search?node=<id>`). The HTML pages reflect Audible's own editorial picks.
- **User-facing real-time** (search, series search, author books, categories listing, per-ASIN details) — Audible's unauthenticated public **JSON catalog API** (`api.audible.<tld>/1.0/catalog/*`).
- **Per-ASIN detail lookups** — Audnexus (`api.audnex.us/books/{asin}`) primary; catalog API used as fallback when Audnexus returns 404, and for the series when Audnexus has none (series fill).

## Architecture

- **Curated HTML (refresh job only):** the three methods called solely by `audible-refresh.processor.ts` (`getPopularAudiobooks`, `getNewReleases`, `getCategoryBooks`) scrape Audible's storefront HTML to inherit editorial curation. Beefed-up retry/backoff knobs (12 retries, 3-min jittered cap) handle 503 storms patiently on the nightly job without slowing healthy users. Storefront yields 0 books for a category (empty page, or every retry failed) → `getCategoryBooks` falls back to the catalog API (`audible-category-fallback.ts`, below). A section whose fetch returns nothing keeps its previous list (see [home-sections.md](../features/home-sections.md#refresh-processor-unified-storage)).
- **JSON catalog API (real-time):** `search`, `searchByAuthorAsin`, `getCategories` (categories listing), and `fetchAudibleDetailsFromApi` (per-ASIN fallback); series search (`audible-series-search.ts`, [own doc](./audible-series-search.md)). Same endpoint used by the official Audible mobile apps. No authentication, no API key, no user credentials, no special headers.
- **Audnexus (per-ASIN):** `getAudiobookDetails` and `getRankingDetails` prefer Audnexus, with catalog API fallback for `getAudiobookDetails`. Both look up only an ASIN-shaped value (`ASIN_PATTERN`, `src/lib/utils/asin.ts`); any other value returns null with no Audnexus or catalog request.
- **Series fill** (`audible-series-fill.ts`, `SeriesFill`, one per service): Audnexus result without a series → `series`/`seriesPart`/`seriesAsin` from `/1.0/catalog/products/{asin}` (same region), only when the chosen entry has a non-empty title, all three or none; every other field stays Audnexus. `getAudiobookDetails(asin, { fillSeries: false })` skips it (bulk-import scan, BookDate `matchToAudnexus`, organize tag lookup when the series is stored).
- **`www.audible.<tld>`:** Used by HTML refresh scraping, by the series detail page (`audible-series.ts`, `/series/{asin}`), and by `getBaseUrl()` for "View on Audible" link generation.

## Data Sources

### Nightly refresh (HTML — `htmlClient`, baseURL `www.audible.<tld>`)

| Operation | Endpoint | Key params |
|---|---|---|
| Popular | `/adblbestsellers` | `pageSize=50`, `page=<n>` (omitted on first page) |
| New releases | `/newreleases` | `pageSize=50`, `page=<n>` (omitted on first page) |
| Category books | `/search` | `node=<categoryId>&pageSize=50&sort=popularity-rank&page=<n>` |
| Category books, fallback (`apiClient`) | `/1.0/catalog/products` | `category_id=<categoryId>&products_sort_by=BestSellers&num_results=50&page=<n>` (0-based) + `CATALOG_RESPONSE_GROUPS` |

Parsed via cheerio. Selectors: `.productListItem` (popular/new releases), `.s-result-item, .productListItem` (categories).

**Category fallback** (`fetchCategoryBooksFromCatalog`, `src/lib/integrations/audible-category-fallback.ts`):
- Runs only when the storefront scrape collected 0 books; works for any category id, top-level or sub-category.
- `fetchWithRetry` on `apiClient` (5 retries), rows mapped by `mapCatalogProduct` (carry `language`).
- Region language, always (as `searchByAuthorAsin`): a product is kept only when its `language` is one of the region's `acceptedLanguageValues`; other languages and no language (mostly podcasts) are left out.
- Admin language filter (#259): applied afterwards by the refresh processor, the same as on storefront rows. Fallback rows always pass it (their language is the region's), so on and off save the same rows.
- Up to `ceil(limit / 50) * 2` pages (filtering drops part of each page); stops at the limit or a page shorter than 50; ASINs deduped.
- A failed catalog page ends the fallback with what earlier pages collected (`[]` if the first fails); logged.

### Real-time (JSON catalog API — `apiClient`, baseURL `api.audible.<tld>`)

| Operation | Endpoint | Key params |
|---|---|---|
| Search | `/1.0/catalog/products` | `keywords=<q>`, `title=`, `author=`, `narrator=` ([filters](#search-filters-title--author--narrator)) |
| Series search | `/1.0/catalog/products` | `keywords=<q>`, then `asins=<series ASINs>` ([audible-series-search.md](./audible-series-search.md)) |
| Author books | `/1.0/catalog/products` | `author=<name>` (name, NOT ASIN) |
| Categories listing | `/1.0/catalog/categories` | `categories_num_levels=2` (top level + `children`, [home-sections.md](../features/home-sections.md)) |
| Single product | `/1.0/catalog/products/{asin}` | — |
| Audnexus (per-ASIN) | `https://api.audnex.us/books/{asin}` | `region={audnexusParam}` |

`AudibleService`'s `products` calls share (series search sets its own groups, has no `page`):
- `num_results` — max **50** (service constant `AUDIBLE_PAGE_SIZE = 50`)
- `page` — **0-indexed at the API** (service public interface is 1-indexed; the service subtracts 1 at the call site). See Gotchas.
- `response_groups=<CATALOG_RESPONSE_GROUPS>`

### Search filters (title / author / narrator)
- `GET /api/audiobooks/search?q=&title=&author=&narrator=&page=`: needs `q` (or `query`) or at least one non-blank filter; all four trimmed (whitespace = absent); otherwise 400 `ValidationError`, no Audible call. Each filter at most `SEARCH_FILTER_MAX_LENGTH` (200) characters, else 400 `Title, author and narrator are each limited to 200 characters`. Response shape unchanged.
- `src/lib/utils/search-filters.ts`: `readSearchFilters` (only the three names, trimmed, blanks dropped), `catalogSearchParams` (`keywords` = trimmed `q`; with no `q`, a Title filter is also sent as `keywords`; then the filters under the same names), `overlongSearchFilters` (route length check), `searchQueryString` (client), `describeSearch` (logs, empty message).
- `search(query, page, { filters })`: other callers (bulk import, BookDate, shelf sync, Discord) pass no filters, so their request is unchanged. No other route parameter reaches the catalog request.
- Matching is Audible's; `title`/`narrator` are undocumented catalog parameters. Filters combine with each other and with `keywords`, so `total_results` and paging count only matches. Word matching in names; `title=` alone is loose (live, `Dune`: 28/50 titles hold the word, 28 without an author), hence the title-as-keywords rule (`Dune`: 45/50, 2 without an author). The admin language filter applies as on any search.

## `response_groups` Constant

`CATALOG_RESPONSE_GROUPS = 'contributors,product_desc,product_attrs,product_extended_attrs,media,rating,series,category_ladders,product_details'`

Populates every `AudibleAudiobook` field. Covered:
- `contributors` → authors (with ASINs), narrators
- `product_desc` → `publisher_summary`, `merchandising_summary`
- `product_attrs` / `product_extended_attrs` / `product_details` → title, subtitle, release_date, language, runtime_length_min
- `media` → `product_images` (cover URLs, uses `500` variant)
- `rating` → `overall_distribution.display_stars`
- `series` → array of `{asin, title, sequence}`
- `category_ladders` → genre names (deduped, capped at 5)

## Gotchas

- **Catalog API cannot filter preorders or surface curated bestsellers.** The API's `BestSellers` sort is a right-now velocity rank that spikes on launch-day promos and preorder windows; the `-ReleaseDate` sort returns 100% future preorders. There is no server-side `release_time`, `released-only`, `customer_rights`, or alternate sort (`Reviewed`, `MostListened`, etc.) — every plausible variant was tested and silently ignored. This is why the nightly refresh job uses the curated HTML storefront pages instead.
- **`author=` takes a name, not an ASIN.** The catalog API has no ASIN-based author param. `searchByAuthorAsin()` queries by name, then filters client-side: keeps only products where `products[].authors[].asin === authorAsin`. Preserves ASIN-authoritative author identity. Also filters by `product.language` via `isAcceptedLanguage()` for the configured region. Optional 4th arg `{ newestFirst: true }` adds `products_sort_by=-ReleaseDate` (strictly descending, preorders first); used only by new-releases-only watched authors ([watched-lists.md](../features/watched-lists.md)). Default order is unchanged (author page, entire-catalog watches).
- **Author `hasMore` comes from the raw page, not the filtered books (#310).** A page can hold no products that pass the ASIN/language filters (namesakes, other languages) while later pages hold more of the author's books. `hasMore` = raw `products` non-empty, `page < AUDIBLE_MAX_AUTHOR_PAGES` (20), and `total_results > page*50` (no total: full raw page). `useAuthorBooks` loads past a page with no books by itself.
- **Invalid ASIN returns HTTP 200 with stub body.** `/1.0/catalog/products/{asin}` responds 200 with `{product: {asin: INPUT}}` and no other fields. `fetchAudibleDetailsFromApi()` detects this via missing `product.title` and returns `null`.
- **`publisher_summary` is HTML.** Converted with `stripHtml()` (`src/lib/utils/strip-html.ts`, regex-based, no cheerio) before populating `description`. Falls back to `merchandising_summary` (plain text) if `publisher_summary` missing.
- **Audnexus details prefer `summary`.** `description` = `stripHtml(summary)` if it is a non-empty string, else `stripHtml(description)` (the short blurb). No catalog call for a missing summary.
- **`description` is plain text, never rendered as HTML.** `stripHtml()`: drop `<script>`/`<style>` blocks → collapse source whitespace → `<br>` = newline, `</p>` = blank line, `<p>`/`<hr>`/div/h1-h6/ul/ol/blockquote and `</li>` = newline, `<li>` = `• ` (case-insensitive; adjacent breaks merge) → strip remaining tags → decode entities in one pass (numeric, common named incl. typographic quotes/dashes and accented letters; exact case first, then case-insensitive; unknown left as-is) → per line collapse spaces/tabs/nbsp and trim, max one blank line. Linear-time on unbalanced input. UI shows it as text (`whitespace-pre-wrap` in the details modal).
- **Series is an array.** `products[].series[]` — a book may belong to multiple series. `pickCatalogSeries()` picks the first entry with non-empty (trimmed) `sequence`, else the first entry; same rule for search, author books, the details fallback and the series fill (series search reads every entry). `sequence` is cleaned by extracting first `/\d+(?:\.\d+)?/` match for numeric ordering.
- **Stub `product_images`:** cover URL reads from `product_images['500']`; missing keys fall back to `undefined`.
- **`page` is 0-indexed (catalog API only).** Despite the default value appearing to be 1, the API returns items `(page * num_results)` through `((page + 1) * num_results - 1)`. So `page=1` fetches items 51–100, not 1–50. All catalog-API service methods accept a 1-indexed `page` and subtract 1 at the axios call. The symptom of getting this wrong is silent: queries whose `total_results ≤ num_results` return an empty `products` array while `total_results` is populated (e.g. author searches for small catalogues). HTML paths use Audible's native 1-indexed `page` query param and omit it on the first page.

## Rate Limiting & Resilience

- **Real-time JSON API paths:** 503s are uncommon. `fetchWithRetry()` uses jittered exponential backoff, 5 retries, retries on 503/429/5xx. Series search instead has its own 5 s + 3 s budget ([audible-series-search.md](./audible-series-search.md)). API responses include `Cache-Control: private, max-age=1800`.
- **Nightly HTML refresh paths:** 503s are more likely (HTML storefront is more rate-sensitive). Same `fetchWithRetry()`, but with `HTML_MAX_RETRIES=12` and `HTML_MAX_BACKOFF_MS=180_000` (3-minute cap on jittered backoff). Healthy refreshes still complete fast (per-page success on attempt 0); users hit by sustained 503 storms grind through patiently rather than abandoning the refresh.
- **Series fill:** `SERIES_FILL_PROFILE` = one attempt (no retries), `timeout` + `AbortSignal.timeout` 5 s (axios `timeout` alone starts only once connected). A transient failure (429, 401/403, 5xx, no response, abort/timeout) pauses fills 15 min (`SERIES_FILL_COOLDOWN_MS`, per `AudibleService` instance): one warn "Series lookups from the Audible catalog paused for 15 min after: <reason> on <asin>" (abort/timeout reads "timeout (5 s)"), a debug line per skipped fill, details still returned without a series; never cached. Any other failure (another 4xx, a malformed product) is cached as "none" with a debug line, no pause. Outcomes (series or "none") cached 24 h per `region:asin`, max 2000 entries, insertion-order eviction. Details fallback keeps `DETAILS_FALLBACK_PROFILE` (5 retries, no deadline, error log).
- **`AdaptivePacer`** — inter-page delay 2–4 s baseline, scales up multiplicatively under retry pressure, with a 45–60 s circuit-breaker cooldown after 3 consecutive retry-pages.
- **Per-batch cooldowns** in `audible-refresh.processor.ts` — 15–30 s between popular/new-releases, 10–20 s between categories.

## Region Configuration

**Status:** Implemented

Configurable Audible region for accurate metadata matching across international stores.

**Supported Regions:**

| Code | Name | HTML baseUrl | apiBaseUrl | isEnglish |
|---|---|---|---|---|
| `us` | United States | `https://www.audible.com` | `https://api.audible.com` | true (default) |
| `ca` | Canada | `https://www.audible.ca` | `https://api.audible.ca` | true |
| `uk` | United Kingdom | `https://www.audible.co.uk` | `https://api.audible.co.uk` | true |
| `au` | Australia | `https://www.audible.com.au` | `https://api.audible.com.au` | true |
| `in` | India | `https://www.audible.in` | `https://api.audible.in` | true |
| `de` | Germany | `https://www.audible.de` | `https://api.audible.de` | false |
| `es` | Spain | `https://www.audible.es` | `https://api.audible.es` | false |
| `fr` | France | `https://www.audible.fr` | `https://api.audible.fr` | false |
| `it` | Italy | `https://www.audible.it` | `https://api.audible.it` | false |

**`AudibleRegionConfig` fields:** `code`, `name`, `baseUrl`, `apiBaseUrl`, `audnexusParam`, `language`.

**Language configs** (`src/lib/constants/language-config.ts`, `LANGUAGE_CONFIGS`): `en`, `de`, `es`, `fr`, `it`. Region → language via `REGION_LANGUAGE_MAP` (`Record<AudibleRegion, …>`, so tsc fails if a region lacks a mapping). Each holds stop words, `characterReplacements`, Anna's Archive/EPUB code, and `scraping` labels/patterns.

| Lang | `audibleLocaleParam` | Author / narrator | Length | Runtime example | `acceptedLanguageValues` |
|---|---|---|---|---|---|
| `it` | `italiano` | `Di:` / `Letto da:` | `Durata:` | `5 ore e 54 min` (`1 ora`) | `italiano`, `italian` |

- `keepsLanguage(language, config)`: accepted language, or no language at all (never treated as foreign). Series search ranks by it; `partitionByLanguage` applies it for the admin language filter ([audible-language-filter.md](audible-language-filter.md)).
- Italian labels (author, narrator, length, language `Lingua:`, release date `Data di pubblicazione:`) were read off audible.it bestsellers, new releases, category search and series pages. `ratingPatterns` / `ratingTextSelector` (`su 5`) and promo `descriptionExcludePatterns` are inferred; no current code path reads them.
- Hour pattern `(\d+)\s*or[ae]\b` requires a word end, so `3 orecchie` is not read as hours.

**Adding a region:** add it to `AudibleRegion` + `AUDIBLE_REGIONS` + `REGION_LANGUAGE_MAP` (every region); a new language also needs a `LanguageConfig` in `LANGUAGE_CONFIGS`. Dropdowns (setup wizard, Plex/ABS settings), `PUT /api/admin/settings/audible` validation, ABS provider (`audible.<code>`) and Audnexus `region=` all derive from `AUDIBLE_REGIONS`.

**Changing region on an existing library:**
- ASINs differ per marketplace, so books already in the library can look missing under the new region; watched-list auto-requests can re-request and re-download them (issue #256, not fixed).
- Home-page category sections store marketplace-specific category node IDs (`UserHomeSection.categoryId`; e.g. audible.it "Adolescenti e Ragazzi" = `21837960031`). After a region change, users must remove their category sections and pick them again from the new region's list; the old IDs do not belong to the new store.

**`isEnglish` flag:**
- Non-English regions show amber warning in region dropdowns (setup wizard + admin settings): "Many features such as search, discovery, and metadata matching are not yet fully supported for non-English regions."
- Dropdown options for non-English regions show `*` suffix.

**Why regions matter:**
- Each Audible region uses different ASINs for the same audiobook.
- Metadata engines (Audnexus / Audible Agent) in Plex / Audiobookshelf must match RMAB's region.

**Configuration:**
- Key: `audible.region` (stored in database)
- Default: `us`
- Set during: Setup wizard (Backend Selection step) or Admin Settings (Library tab)
- Auto-detection: Service checks config before each request and re-initializes if region changed.
- Cache clearing: Region change clears ConfigService cache and AudibleService state.
- Automatic refresh: Region change triggers `audible_refresh` job.

**Per-region HTTP clients (on init):**
- `apiClient` — `baseURL=apiBaseUrl`, `Accept: application/json`, `User-Agent: ReadMeABook/1.0`, no language/ipRedirect params. Used for the real-time JSON catalog operations (search, series search via `fetch(url, config, { catalog: true })` = one attempt, author books, categories listing, per-ASIN details fallback).
- `htmlClient` — `baseURL=baseUrl`, rotating browser headers (`pickUserAgent` + `getBrowserHeaders`), default params `ipRedirectOverride=true` + `language=<audibleLocaleParam>`. Used by the nightly discovery refresh (`/adblbestsellers`, `/newreleases`, `/search?node=...`), by the series detail page (`audible-series.ts`), and by `getBaseUrl()`-based link generation.
- Audnexus calls include `region=<audnexusParam>`.

**Files:**
- Types: `src/lib/types/audible.ts`
- Service: `src/lib/integrations/audible.service.ts`
- Series detail (HTML): `src/lib/integrations/audible-series.ts` (fetch/orchestration), `src/lib/integrations/audible-series-parsers.ts` (Cheerio parsing)
- Series search (catalog API): `src/lib/integrations/audible-series-search.ts`, `audible-series-rank.ts`
- Category fallback (catalog API): `src/lib/integrations/audible-category-fallback.ts`
- Config: `src/lib/services/config.service.ts`
- API: `src/app/api/admin/settings/audible/route.ts`

## Series Page Dual Layout

**Status:** ✅ Handled | Audible A/B-serves two different `/series/{asin}` layouts per request

Roughly 40% of requests return the **modern** layout, the rest **legacy**. The same URL flips between them request-to-request. All parsers in `audible-series-parsers.ts` try modern first, then fall back to legacy. The layouts are disjoint — a modern page contains zero legacy markers and vice versa.

| Field | Modern | Legacy |
|-------|--------|--------|
| Books | `<adbl-product-row>` inside `#series-titles` | `<li class="productListItem">` / `.bc-list-item` |
| Book metadata | `<script type="application/json">` per row: `{authors[{name,url}], narrators[{name}], duration, language, releaseDate, rating{value,count}}` | scraped from `.authorLabel` / `searchNarrator=` anchors / `.runtimeLabel` / `.ratingsLabel` |
| Book count | `<span slot="child">4 books in series</span>` | `"4 books"` span text |
| Series rating | `<adbl-star-rating slot="rating" value count>` | `div.bc-review-stars[aria-label]` + `span.series-rating` |
| Description | `#series-about adbl-text-block` (read `<p>` only — `[slot="title"]` is a heading) | `.bc-expander-content` |
| Cover | first row's `adbl-product-image img` | `.productListItem img` |
| Tags, similar series | `adbl-chip.related-tag`, `adbl-product-carousel#SeriestoSeries` (identical in both) | same |
| Position (#599) | `series-header` attribute ("1. Titel", "Book N", "Vol. N") | `h2` label, only when the title came from `h3`/`.bc-heading` and the h2 is label-shaped |

**Critical:** carousel content describes *other* series. `outsideCarousel()` excludes `adbl-product-carousel` descendants from book-count, rating, cover and row selection — the "Listeners also enjoyed" carousel carries its own `slot="child-count"` values.

Modern rows yield strictly richer data (`releaseDate` as `YYYY-MM-DD`, `language`, real narrator arrays, author ASIN). Legacy rows carry a `Release date: MM-DD-YY` label (.com) that is not parsed, so legacy books are undated (new-releases-only watches skip them until a dated layout is served). `parseSeriesBooks()` returns legacy results only when zero modern rows parse.

`scrapeSeriesPage()` logs a warning when the header reports books but zero rows parse — that signals Audible changed its markup again.

Positions are stored normalized in `seriesPart` ("1", "1.5"; ranges = unknown) via `normalizePosition()`; every row is stamped `seriesAsin` = the page's series ASIN. Catalog rows (search, author books) run the sequence through `normalizePosition()` too (`pickCatalogSeries`); a range stays raw, so it reads as unknown. A debug line logs the layout and how many rows carry a label. Fallback `fillSeriesPositions()` (`audible-series-positions.ts`, run inside the heal on series views): candidates = unlabelled rows local dedup would merge, plus unlabelled rows a work links to another row in view (from the heal's one `work_asins` lookup, titles may differ). One catalog batch call per 50 candidates (`asins=…&response_groups=series&num_results=N`, 3 s deadline each, no retry) reads the `series[]` entry matching the page's series ASIN. 24 h cache per region:series ASIN:ASIN (a book in two series keeps each position); a non-transient failure (e.g. HTTP 400) is cached as unknown for that chunk; 15 min pause after 429/401/403/5xx/timeout, separate from the details fill pause (each pauses on its own failures); failure = positions unknown.

## Unified Matching (`audiobook-matcher.ts`)

**Status:** Production Ready (ASIN-Only Matching)

Single matching algorithm used everywhere (search, popular, new-releases, jobs).

**Process (Library Availability Checks):**
1. Query DB directly by ASIN (indexed O(1) lookup)
2. Check ASIN in dedicated field (100% confidence)
3. Check ASIN in plexGuid (backward compatibility)
4. Return match or null (no fuzzy fallback)

**Match Priority:**
- `findPlexMatch()`: ASIN (field) → ASIN (GUID) → null
- `matchAudiobook()`: ASIN → ISBN → null

**Note:** Fuzzy matching (70% threshold) is preserved in `ranking-algorithm.ts` for Prowlarr torrent ranking. Library availability checks require exact ASIN matches only.

## Dedup & Works Table

**Status:** ✅ Implemented | Two-pass dedup on every discovery view + cross-batch identity via works table

Discovery views (search, author books, series detail) collapse duplicate Audible listings for the same recording (publisher re-listings, regional re-issues, full-cast vs single-narrator productions) into a single card. Two passes run in sequence:

1. **Local pass — `deduplicateAndCollectGroups()`** (`src/lib/utils/deduplicate-audiobooks.ts`)
   - Stateless, in-memory. Keys books by normalized title + sorted narrator set + duration (±max(5%, 10 min) tolerance), with subtitle compatibility to keep distinct series entries separate.
   - Volume veto (`src/lib/utils/series-volume.ts`, #599): a book joins a sub-group only if it is a different volume of no member. Levels: **heal** = same series (`seriesAsin`, else normalized series name) + both positions known + different; **dedup** = heal + "Band/Book/Vol./… N" at the end of subtitle vs subtitle or title vs title with the same non-empty series-name prefix; **collapse** = dedup + bare trailing title number. Unknown on either side = compatible (re-listings keep merging).
   - `DedupGroup.persistable` = positions settled (every member has a position, or none is in a series). Unsettled merges are display-only.
   - Picks a canonical representative per group by `metadataScore()` (cover + rating + duration + description + narrator + release date + genres).
   - Emits `DedupGroup[]` describing every multi-ASIN collapse → handed to `persistDedupGroups()` for the works table.

2. **Works pass — `collapseByExistingWorks()`** (`src/lib/services/works.service.ts`)
   - Async DB lookup. Reads `work_asins` for every ASIN in the local-passed list and collapses any books sharing a `workId` to one representative (same `metadataScore()` ranking).
   - Catches duplicates the local pass misses: source-metadata divergence (e.g. HTML scraper captured different narrators), cross-page splits (paginated series), or non-matching field shapes.
   - Degrades gracefully — returns the input unchanged on DB failure (view still renders).
   - Never collapses known different volumes: `partitionVolumes()` (collapse level, anchor = canonical ASIN in view, else first) splits each work in memory. No writes.

3. **Heal — `detachVetoedAsins()`** (`src/lib/services/works-heal.ts`, #599)
   - Runs on the pre-dedup rows, awaited before persist/collapse (series, search, author routes) and before the owned check (watched series and authors, `healDedupeAndPersist()`). `detachVetoedAsins(rows, seriesAsin?)` never throws and returns the rows; with `seriesAsin` it fills positions first (see the fallback above). Search is optional-auth, so unauthenticated GETs can trigger it (bounded, idempotent). Watched authors: the new-only list heals only after the entire list's groups are written (no concurrent writes).
   - Per work with 2+ rows in view and its canonical ASIN in view (`canonicalByWork()`: the lowest flagged ASIN, same rule as the collapse; a work whose canonical is out of view is skipped): `partitionVolumes()` at heal level; each non-anchor class moves to a new work (title/author from the class anchor, even when that row cannot move) in one transaction: `work.create` → `updateMany where asin in class AND workId = stale`; count 0 → rollback (concurrent view or rerun). Sequential, only `source = 'dedup_auto'` rows move, the anchor never moves. Partial count commits (benign split).
   - Known flap (bounded, self-correcting): when the catalog has no series data for two volumes they count as settled (`positionsSettled`), so search can save their merge; the next series view (labels or the fallback) heals it again.
   - Re-listing into an outside work: a group joins a single touched work that holds outside ASINs without checking those ASINs (as before #599); if that work wrongly links another volume, the next series view heals it.

### Works Table Schema
- `Work { id, title, author }` — one row per logical book
- `WorkAsin { id, workId, asin, narrator?, durationMinutes?, isCanonical, source, createdAt }` — many ASINs per Work

### Population Layers
- **Layer 1 (auto):** `persistDedupGroups()` writes groups with `persistable !== false`, each in its own try. Merge rule (#599): a touched work is absorbed only if all its ASINs are in the group; at most one touched work may hold outside ASINs (it is the target). With 2+ such works: no merge, unlinked group ASINs join the canonical ASIN's work (nothing written if the canonical ASIN is unlinked). Rows move by `asin in group`; only works left empty are deleted (`asins: { none: {} }`). New rows use `createMany({ skipDuplicates: true })`; a new work whose rows were all taken meanwhile is deleted.
- **Layer 2 (seed):** `seedAsin()` writes a single-ASIN work at request creation time, ensuring every requested ASIN has an entry to grow from.

### Read Paths
- **`collapseByExistingWorks()`** — view-level collapse (this section).
- **`getSiblingAsins()`** — library availability matching (`audiobook-matcher.ts`, incl. `getAvailableAsins()` for "hide available"), request-creation duplicate prevention (`request-creator.service.ts`), watched-list owned check, ignored-audiobook expansion. Returns sibling ASINs grouped by input ASIN. A wrong link here hides a book everywhere, which is why persisting needs settled positions.
- **Collapsed-card editions** (`src/lib/utils/collapsed-card-editions.ts`): owned check in the five dedup call sites reads the view's own `DedupGroup.allAsins`, not the works table: a card is owned when any edition merged into it (or a works sibling of one) is in the library. Covers display-only groups (`persistable: false`) and groups whose background persist has not landed.
  - Catalog (series, search, author routes): `enrichAudiobooksWithMatches(books, userId, editionsByCard(groups))` → `markOwnedViaEditions()`: `isAvailable` + `plexGuid` follow the library item; the card keeps the representative's ASIN and data. Best-effort (error = unchanged). Returns card ASIN → library item `{asin, plexGuid}`; with the works-sibling expansion's hits these go to `getOpenIssuesByAsins(asins, ownedThrough, ownItemByCard)` (same single query): `hasReportedIssue` is also true when the book linked to that item (`absItemId`/`plexGuid`) or the book with its ASIN (ignoring case) has an open issue (reports from such a card land there, #639). `ownItemByCard` (card ASIN → `plexGuid` of its direct match): the item's own card is also true when the book linked to its item has an open issue (a report from it lands there first).
  - Watched series/authors: `dedupeAndPersist()` returns `groups`; `getOwnedAsins(withEditionAsins(...))` + `isCardOwned()` skip the representative when another merged edition is owned.
  - Not used by `request-creator.service.ts` (ASIN + works siblings only) or the non-dedup views (popular, new releases, categories).

### Narrator Capture in HTML Scrapers
- HTML scrapers (`audible-series.ts`, the two `parse*Items` parsers in `audible.service.ts`) capture **all** narrator anchors via `extractAllNarrators()` (`src/lib/utils/extract-narrator.ts`). Multi-narrator productions render each name as its own `<a href="?searchNarrator=...">` link; capturing only the first (prior bug) made co-narrated audiobooks fail to dedup. Order is not significant — `normalizeNarrator()` sorts before comparison.

### Wired Routes
- `src/app/api/audiobooks/search/route.ts`
- `src/app/api/authors/[asin]/books/route.ts`
- `src/app/api/series/[asin]/route.ts` (the heal gets the series ASIN, so it fills positions first)

Five dedup call sites persist groups: the three routes above, watched series and watched authors (`watched-lists-releases.ts`). All five heal first. Watched-list jobs run the local pass only (no collapse) — they don't render a view, and the downstream `request-creator.service.ts` already does sibling-aware dedup at request creation time.

## Database-First Approach

**Status:** Implemented

Discovery APIs serve cached data from DB with real-time matching.

**Flow:**
1. `audible_refresh` cron runs daily → fetches 200 popular + 200 new releases + user-configured categories by scraping Audible's curated HTML storefronts (`/adblbestsellers`, `/newreleases`, `/search?node=<id>&sort=popularity-rank`).
2. Downloads and caches cover thumbnails locally.
3. Stores metadata in `audible_cache`, ranked entries in `audible_cache_categories` with reserved IDs (`__popular__`, `__new_releases__`) and user category IDs.
4. Cleans up unused thumbnails after sync.
5. API routes query `AudibleCacheCategory` by categoryId → join with `AudibleCache` metadata → apply real-time matching → return enriched results.
6. Homepage loads instantly (no Audible HTTP hits at request time).

## Thumbnail Caching

**Status:** Implemented

Cover images cached locally to reduce external requests.

- Downloads covers during `audible_refresh` job.
- Stores in `/app/cache/thumbnails` (Docker volume).
- Serves via `/api/cache/thumbnails/[filename]`.
- Auto-cleanup of unused thumbnails.
- Falls back to original URL if cache fails.
- 24-hour browser cache headers.
- Filename: `{asin}.{ext}` (e.g. `B08G9PRS1K.jpg`).

**Files:**
- Service: `src/lib/services/thumbnail-cache.service.ts`
- API Route: `src/app/api/cache/thumbnails/[filename]/route.ts`
- Storage: Docker volume `cache` mounted at `/app/cache`

## App-Level API Endpoints

**GET /api/audiobooks/popular?page=1&limit=20**
**GET /api/audiobooks/new-releases?page=1&limit=20**

Response:
```typescript
{
  success: boolean;
  audiobooks: EnrichedAudibleAudiobook[];
  count: number;
  totalCount: number;
  page: number;
  totalPages: number;
  hasMore: boolean;
  lastSync: string | null; // ISO timestamp
  message?: string; // if no data
}
```

## Data Models

```typescript
interface AudibleAudiobook {
  asin: string;
  title: string;
  subtitle?: string; // Audnexus `subtitle` / catalog `subtitle` (non-empty strings only); metadata tags
  author: string;
  authorAsin?: string;
  narrator?: string;
  description?: string;
  coverArtUrl?: string;
  durationMinutes?: number;
  releaseDate?: string;
  rating?: number;
  genres?: string[]; // display: genres + sub-genre tags, max 5
  primaryGenres?: string[]; // top-level genres only (Audnexus type 'genre' / top of each catalog ladder); metadata tags
  series?: string;
  seriesPart?: string;
  seriesAsin?: string;
  language?: string;
  formatType?: string;
  publisherName?: string;
}

interface EnrichedAudibleAudiobook extends AudibleAudiobook {
  availabilityStatus: 'available' | 'requested' | 'unknown';
  isAvailable: boolean;
  plexGuid: string | null;
  dbId: string;
}

interface AudibleSearchResult {
  query: string;
  results: AudibleAudiobook[];
  totalResults: number;
  page: number;
  hasMore: boolean;
}

interface AuthorBooksResult {
  books: AudibleAudiobook[];
  hasMore: boolean;
  page: number;
  totalResults: number;
}
```

## Tech Stack

- `axios` (HTTP, two clients: `apiClient` for JSON catalog API incl. series search, `htmlClient` for HTML refresh + the series detail page)
- `cheerio` (HTML parsing for refresh job and the series detail page, `audible-series.ts`)
- Audnexus API (per-ASIN details, primary)
- PostgreSQL (`audible_cache`, `audible_cache_categories`)

## Fixed Issues

**Series volumes merged as duplicates and remembered (#599, 2026-11-15)**
- **Problem:** Vols 1-3 of a German light-novel series (same title, narrator, ~500 min) showed as one book; vols 2/3 counted as owned once vol 1 was in the library.
- **Root cause:** Local dedup never read positions; series page rows dropped the position label; every multi-ASIN group was persisted and merged all works it touched, so one false merge stuck and leaked through `getSiblingAsins()`.
- **Fix:** Position labels + volume veto + persist only settled groups + merge rule + heal on the five call sites (see Dedup & Works Table). Trade-off: a re-listing group with series data on only some members no longer persists.
- **Location:** `series-volume.ts`, `deduplicate-audiobooks.ts`, `audible-series-parsers.ts`, `audible-series.ts`, `audible-series-positions.ts`, `works.service.ts`, `works-heal.ts`, `watched-lists-releases.ts`, the three routes.

**Home sections emptied by one failed nightly refresh (#507, 2026-11-02)**
- **Problem:** After a night when the storefront answered `Request failed (503)` through all 12 retries, the job logged `fetched 0 books` and the category section showed "No audiobooks yet" until a later good night.
- **Root cause:** `persistSectionBooks` deleted a section's rows before checking that the fetch returned anything, and counted the category as synced. The storefront's 503s are intermittent; nothing in the request was shown to cause them.
- **Fix:** A fetch with 0 books (before the language filter) keeps the section's previous rows, logs one warning naming the section, and isn't counted in `categoriesSynced` (popular, new releases and categories). `getCategoryBooks` falls back to the catalog API's bestsellers for the category when the storefront yields 0 books. A category that is genuinely empty keeps its last list.
- **Location:** `src/lib/processors/audible-refresh.processor.ts`, `src/lib/integrations/audible-category-fallback.ts` (new), `audible.service.ts`; tests `tests/processors/audible-refresh.processor.test.ts`, `tests/processors/audible-refresh-language.test.ts`, `tests/integrations/audible-category-fallback.test.ts`.

**Author pages missing books (#310 part 1, 2026-10-27)**
- **Problem:** Author pages (e.g. J.R.R. Tolkien) and entire-catalog watched authors stopped before the end of the author's catalog.
- **Root cause:** `searchByAuthorAsin` set `hasMore` only when the page had books left after the author-ASIN/language filters, so a page of namesakes or other languages ended paging; `scanAuthorBooks` (relevance scan) also stopped at such a page.
- **Fix:** `hasMore` from the raw catalog page, capped at `AUDIBLE_MAX_AUTHOR_PAGES` (20); the relevance scan reads on to its 4-page cap; `useAuthorBooks` loads past an empty page and shows loading, not "No books found", while it does.
- **Location:** `src/lib/integrations/audible.service.ts`, `src/lib/services/watched-lists-releases.ts`, `src/lib/hooks/useAuthors.ts`; tests `tests/integrations/audible-author-paging.test.ts`, `tests/lib/hooks/useAuthors.test.tsx`.

**Series missing from book details and requests (#446, 2026-10-26)**
- **Problem:** Book details showed no series line for some books, most often the newest in a series; requesting one saved no series, so `{series}` and the series tag stayed empty.
- **Root cause:** `getAudiobookDetails` returned the Audnexus result whenever Audnexus knew the book; Audnexus has no `seriesPrimary` for some books (stale records) while the catalog lists the series.
- **Fix:** series fill from the catalog (see Architecture, Rate Limiting). Existing requests pick the series up at organize (series backfill); books already organized keep their folder and tags.
- **Location:** `src/lib/integrations/audible-series-fill.ts` (new), `audible.service.ts`; tests `tests/integrations/audible-series-fill.test.ts`, `audible-series-pick.test.ts`, `tests/services/request-creator-series.test.ts`.

**Book summaries cut short to the Audnexus blurb (#324, 2026-10-19)**
- **Problem:** Book details showed only a one- or two-sentence blurb instead of the full publisher summary; multi-paragraph summaries ran together on one line.
- **Root cause:** `fetchFromAudnexus` used `data.description || data.summary`; Audnexus `description` is the short merchandising blurb, `summary` the full HTML summary. The old inline `stripHtml` also collapsed all whitespace, dropping paragraph breaks.
- **Fix:** Prefer `summary` (via `stripHtml`), fall back to `description`. `stripHtml` moved to `src/lib/utils/strip-html.ts` and keeps paragraphs/line breaks. Fix first proposed by sean0407 in #360.
- **Location:** `src/lib/integrations/audible.service.ts` (`fetchFromAudnexus`); `src/lib/utils/strip-html.ts` (new); `tests/utils/strip-html.test.ts` (new).

**Series pages intermittently empty — blank cover, correct count, no books (2026-08-11)**
- **Problem:** Loading a series showed a blank cover and the right book count in the card, but an empty "Books in Series" table. Refreshing a few times fixed it. Logs showed `Series detail complete: "..." (0 books)` alternating with `(4 books)` for the same ASIN seconds apart.
- **Root cause:** Audible A/B-serves two different `/series/{asin}` layouts. `parseSeriesBooks` only matched the legacy `.productListItem` / `.bc-list-item` markup; the modern layout renders books as `<adbl-product-row>` web components and contains **zero** legacy classes. Probing one URL 12× returned the modern layout 5 times. The header (`h1`, book-count span) parses identically in both, which is why the count stayed correct while the list emptied. Same cause silently dropped `coverArtUrl`, `rating`, `ratingCount` and `description`.
- **Scope:** series pages only — `/search`, `/author/` and `/adblbestsellers` returned legacy markup on 6/6 probes each.
- **Fix:** Extracted all Cheerio parsing into `audible-series-parsers.ts` and made every parser modern-first with legacy fallback. Modern rows read their embedded JSON blob (structured narrators, author ASIN, duration, rating, releaseDate), so they carry more data than the legacy path. Added `outsideCarousel()` so similar-series carousel values can't be mistaken for this series', and a layout-drift warning when the header reports books but no rows parse.
- **Location:** `src/lib/integrations/audible-series-parsers.ts` (new); `src/lib/integrations/audible-series.ts` (now fetch/orchestration only); `tests/integrations/audible-series-parsers.test.ts` (new, dual-layout parity tests).

**Series-page duplicates not collapsing across user views (2026-05-14)**
- **Problem:** Two re-listings of the same audiobook (same title, same narrator set, same duration, different ASINs) showed as two cards on series detail pages, even after the works table had already linked them via search-page dedup.
- **Root cause (two-part):** (1) HTML scrapers used `$el.find('a[href*="searchNarrator="]').first()` for multi-narrator productions, capturing only the first co-narrator. So two listings of the same recording landed in `deduplicateAndCollectGroups` with mismatched single-narrator strings and never merged. (2) `deduplicateAndCollectGroups` was stateless — it wrote to the works table but never read it back, so even when one path (e.g. search) successfully merged two ASINs and persisted the Work, every other path (series, author books) re-derived the dedup decision from scratch and split them again.
- **Fix:** (1) New `extractAllNarrators()` helper (`src/lib/utils/extract-narrator.ts`) captures every `searchNarrator=` anchor and joins them; all three HTML scrapers route through it. (2) New `collapseByExistingWorks()` consults the works table after the local pass and collapses any remaining books sharing a `workId`. Wired into the three user-facing discovery routes (search / author books / series detail). Skipped for watched-list background jobs — those feed `request-creator.service.ts` which already does sibling-aware dedup.
- **Location:** `src/lib/utils/extract-narrator.ts` (new); `src/lib/integrations/audible-series.ts` (parseSeriesBooks); `src/lib/integrations/audible.service.ts` (parseProductListItems + parseSearchResultItems); `src/lib/utils/deduplicate-audiobooks.ts` (`metadataScore` exported); `src/lib/services/works.service.ts` (`collapseByExistingWorks` added); three API routes updated.

**Discovery refresh reverted to curated HTML scraping (2026-05-14)**
- **Problem:** After switching all catalog ops to the JSON catalog API in `f564d0a`, the nightly discovery refresh (Popular / New Releases / user-configured Categories) started serving junk: New Releases became 100% preorders out to 2027, and Popular was dominated by launch-day no-name shovelware.
- **Root cause:** `products_sort_by=BestSellers` is a right-now sales velocity rank that spikes on launch promos and preorder windows; `-ReleaseDate` returns all catalog items in date order with no released-only filter. The catalog API exposes no server-side filter to exclude preorders or sort by established popularity (verified by exhaustively testing `release_time`, `availability_status`, `customer_rights`, `Reviewed`/`MostListened`/`SalesRank` sorts — all silently ignored or rejected). Doing the curation client-side would have made RMAB the editorial curator, which Audible's storefront pages already do well.
- **Fix:** Hybrid architecture — the three refresh-only methods (`getPopularAudiobooks`, `getNewReleases`, `getCategoryBooks`) went back to scraping Audible's curated HTML storefronts (`/adblbestsellers`, `/newreleases`, `/search?node=<id>&sort=popularity-rank`). All user-facing real-time paths (search, author books, categories listing, per-ASIN details) stayed on the JSON catalog API. To keep the higher-503-risk HTML traffic resilient on the unattended nightly job, `fetchWithRetry()` accepts an optional `maxBackoffMs` cap and HTML callers use `HTML_MAX_RETRIES=12` + `HTML_MAX_BACKOFF_MS=180_000` (3-min cap). Healthy users finish quickly; 503-blocked users grind through patiently.
- **Location:** `src/lib/integrations/audible.service.ts` (three methods + two private parsers `parseProductListItems` / `parseSearchResultItems`); `src/lib/utils/scrape-resilience.ts` (`jitteredBackoff` cap parameter).

**Audiobookshelf metadata matching not respecting configured region (2026-01-28)**
- **Problem:** `triggerABSItemMatch()` hardcoded `'audible'` provider (audible.com) instead of respecting user's configured Audible region.
- **Impact:** Users with non-US regions (CA, UK, AU, IN) had incorrect metadata matching in Audiobookshelf, causing wrong ASINs.
- **Fix:** Added `mapRegionToABSProvider()` to convert RMAB region codes to Audiobookshelf provider values. US → `'audible'`, others → `'audible.{region}'` (e.g. `'audible.ca'`, `'audible.uk'`).
- **Location:** `src/lib/services/audiobookshelf/api.ts:14, 147`

**Non-English locale pages served to users outside US (2026-02-05)**
- **Problem:** Audible uses IP geolocation to serve locale-specific pages. `ipRedirectOverride=true` only prevents region redirects, NOT language/locale changes.
- **Impact:** Users self-hosting from non-English-speaking countries got non-English content on HTML-scraped surfaces.
- **Fix:** Added `language=<audibleLocaleParam>` default param on `htmlClient` (axios default params). Still in effect for the remaining HTML paths (the nightly refresh and the series detail page, `audible-series.ts`). **Not applied to `apiClient`** — the catalog JSON API is region-bound via `apiBaseUrl` and does not require the language param.
- **Location:** `src/lib/integrations/audible.service.ts` — `initialize()` (htmlClient params)

## Related

- [Audible Series Search](./audible-series-search.md)
- [Audiobookshelf Integration](./audiobookshelf.md)
- [Plex Integration](./plex.md)
- [Ranking Algorithm](../phase3/ranking-algorithm.md)

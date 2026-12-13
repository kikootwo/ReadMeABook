# Request Validation (body size limits, zod)

**Status:** ✅ Implemented | Request size limits for API route bodies; shared input-bounds helpers for zod schemas and validation errors

## Overview
API routes read JSON bodies through `readJsonBody` (`src/lib/utils/request-body.ts`), which applies a size limit, then validate them with zod (v4, `^4.6.7`) schemas. `src/lib/utils/zod-validation.ts` holds the shared helpers for array bounds, the `details` returned on a validation error, and the log line.

## Request Size Limits
| Tier | Constant | Limit | Routes |
|---|---|---|---|
| Sign-in | `AUTH_JSON_BODY_LIMIT_BYTES` | 64 KB | POST auth/admin/login, auth/local/login, auth/token/login, auth/register, auth/refresh, auth/plex/switch-profile, admin/users (add local user) |
| Default | `JSON_BODY_LIMIT_BYTES` | 1 MB | every other API route body |
| Bulk import | `BULK_IMPORT_JSON_BODY_LIMIT_BYTES` | 32 MB | POST admin/bulk-import/execute |
| Torrent upload | `TORRENT_UPLOAD_JSON_BODY_LIMIT_BYTES` | 3 MB | POST admin/requests/[id]/add-torrent (base64 .torrent ≤ 2 MiB, [manual-torrent-download.md](../phase3/manual-torrent-download.md)) |

- **Call pattern** (all API body reads; never `request.json()`/`.text()`/`.formData()`/`.arrayBuffer()`/`.body` directly):
```ts
const bodyResult = await readJsonBody(request);          // or { maxBytes: AUTH_JSON_BODY_LIMIT_BYTES }
if (!bodyResult.ok) return bodyResult.response;
const { name } = bodyResult.data;
```
- **Over the limit:** 413 `{ error: 'PayloadTooLarge', message: 'Request body is larger than <limit>' }`; one `warn` log (path, limit, declared length), never the body.
- **Content-Length over the limit:** the handler answers 413 without reading the body; Node then reads and discards the rest of the declared body on that connection. **No/smaller Content-Length (chunked):** bytes counted while reading; reading stops once past the limit and the reader is released (not cancelled: cancelling closes the connection before the 413 is sent).
- **Within the limit:** parsed with `new Response(bytes).json()`, identical to `request.json()` (same BOM handling, same `SyntaxError` for invalid/empty bodies, so each route's catch keeps its status).
- **`requireJsonContentType`:** 415 `{ error: 'UnsupportedMediaType', message: 'Content-Type must be application/json' }` before reading unless the media type is `application/json` (parameters allowed). Used by POST auth/admin/login and auth/local/login.
- **`fallback`:** `readJsonBody(request, { fallback: {} })` returns the fallback for a missing/invalid body (replaces `request.json().catch(() => ({}))`); over-limit still 413.
- **Body already read / locked:** throws the same `TypeError` as `request.json()` (even with `fallback`).
- **Test doubles:** an object without `body` (e.g. `{ json: vi.fn() }` in route tests) is passed to its own `json()`; a real `Request` always has `body` (stream or null).
- **Convention test:** `tests/api/request-body-convention.test.ts` scans `src/middleware.ts`, `src/app/**/route.{ts,tsx,js}` and `src/lib/**` (whitespace collapsed, so calls split across lines count). It fails on: a receiver whose name contains `req` (or `(request as X)`) calling `json`/`text`/`formData`/`arrayBuffer`/`blob` as `.x()`, `?.x()`, `.x?.()` or `["x"]()`; `.body`/`.clone` on `req`/`request`/`*Req`/`*Request`; destructuring those members from such a receiver. Not caught: a request aliased to a name without `req`.
- **Page routes:** `next.config.ts` `experimental.proxyClientMaxBodySize: '64kb'`. Page routes take no request body; this keeps Next's middleware body copy for page paths small (bodies over it are cut off, with a "Request body exceeded 64KB" warning in the log).
- **Reverse proxies:** a proxy's own limit applies first (nginx default `client_max_body_size 1m`: raise it for bulk imports over 1 MB).

## Key Details
- **Arrays:** use `boundedArray(element, max, { min?, unique? })`, not `z.array(element).max(n)`. A pre-check reads only the array's `length` before any element is visited: out-of-bounds gives one `too_big`/`too_small` issue at the array's path (`origin: 'array'`, `maximum`/`minimum`, `inclusive: true`; same fields and default message as `z.array().max()`/`.min()`); in-bounds arrays and non-arrays parse exactly like `z.array(element)` (same issue paths/messages). Every array in a request schema needs a max.
  - The length issue aborts (`continue: false`, stripped by zod from the returned issue): parsing stops, so a parent `.refine`/`.superRefine` never sees the out-of-bounds list.
  - zod >=4.6.6 also stops at a *leading* `.max()` before reading elements, but not for arrays without a max or after a non-size check (`.refine().max()`), and not for records/objects. `boundedArray` stays required.
  - **Convention test:** `tests/api/zod-schema-convention.test.ts` fails on `z.array`/`z.set`/`z.map`/`z.tuple` or `.array()` in `src/` outside `zod-validation.ts`, on any `import`/`export ... from 'zod'` other than `import { z } from 'zod'`, and on any `zod/*` subpath (`zod/v3`, `zod/v4`, `zod/compile`, ...).
  - **Dependency check:** `tests/utils/zod-validation.test.ts` asserts `z.array(z.string()).max(10)` (alone and inside `z.object`) rejects a 10^6-element array with 1 issue and 0 element reads; it fails if zod resolves below 4.6.6.
  - `unique: true` removes duplicates after the length check (notification `events`).
- **Response:** `details: zodIssueDetails(error)` → `ValidationIssueDetail[]`: first `MAX_VALIDATION_ISSUES` (20) issues, each an **allowlist** of `code`, `path`, `message` (over 500 chars cut to 500 + `...`) and the constraint fields `origin`, `minimum`, `maximum`, `inclusive`, `expected`, `format`, `values` (copied only when a string, finite number, boolean or array of those). Never `input` or any other field. zod 4 messages name schema values only (the notification events enum message lists every key and stays whole). Don't return `error.issues` directly.
  - Codes seen: `invalid_type` (`expected`), `too_big`/`too_small` (`origin`), `invalid_value` (enums; `values`), `invalid_format` (`format`: `url`, `regex`, `datetime`, `guid`), `custom`.
- **Logging:** `logger.error(msg, { error: errorForLog(error) })` — ZodError → `Validation failed: <n> issue(s) at <path>, <path>, <path>, ...` (paths truncated to 100 chars); other errors → `error.message`. Never log a ZodError's `message`.
- **Short message field:** `message: details[0]?.message` (from `zodIssueDetails`, so capped) where a route surfaces one line (Goodreads shelves).

- **Pagination params:** `parseInt` of a non-numeric value is `NaN`, which passes `< 1` checks and makes Prisma throw (500). Browse routes (`/api/audiobooks/popular`, `new-releases`, `category/[categoryId]`) require `Number.isInteger(page/limit)` (else 400); `/api/admin/requests` falls back to page 1. `GET /api/audiobooks/[asin]` requires `/^[A-Z0-9]{10}$/i`.

## zod 4 Schema Behaviour (request schemas)
| Check | Behaviour |
|---|---|
| `.datetime()` (API token `expiresAt`) | RFC 3339 with `Z` and seconds: `toISOString()` passes; `T10:20Z`, offsets and date-only → 400 |
| `.guid()` (admin token `userId`) | any 8-4-4-4-12 hex id (`.uuid()` would require RFC 9562 version/variant digits) |
| `.url()` (watched author/series `coverArtUrl`) | parseable URL; the stored value is trimmed (any surrounding whitespace removed) |
| string `.min()`/`.max()` | counts code points (an emoji is 1, not 2) |
| `z.record(z.string(), z.any())` (notification `config`) | key schema required; `[]`, `null`, strings → 400 |
| `z.number()` | rejects ±Infinity; `.int()` rejects ints above 2^53 |

## Example
```ts
const Body = z.object({ ids: boundedArray(z.string(), 50, { min: 1 }) });
// catch (error) {
logger.error('Failed to save', { error: errorForLog(error) });
if (error instanceof z.ZodError) {
  return NextResponse.json({ error: 'ValidationError', details: zodIssueDetails(error) }, { status: 400 });
}
```

## Related: [backend/services/logging.md](services/logging.md), [backend/middleware.md](middleware.md)

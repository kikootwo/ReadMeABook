# Audiobook release language filter (#227)

Admin → Settings → Indexers → Auto-Search Behavior → **Filter audiobook releases by language**.

- Off by default. Applies to audiobook torrents and NZBs. Independent of [Audible edition filtering](../integrations/audible-language-filter.md).
- Estimates a language from the original release name. No audio inspection, external classifier or permanent blocklist entry.
- For English downloads with the [#227](https://github.com/kikootwo/ReadMeABook/issues/227) naming pattern, choose English, Strict and allow unknown languages. A region tag can be wrong. Use Conservative if missing good matches matters more.

## Requesting a different language

- The card's **Request** button uses the admin default. For a different language, click the cover, choose **Preferred language** in the details popup, then click **Request Audiobook**. The picker resets to **Use system default** on a different book or a new opening. It is hidden when the admin filter is off, on ebooks, and on access requests.
- **Use system default** stores NULL, so each search uses the current system preference. A specific language overrides only the target for this request, including after approval, retries and next-release searches. The admin enable switch, confidence mode, unknown policy, indicators and excluded terms still apply.
- Automatic search tries qualifying matches of the preferred language first, including the admin default and Audible region. If none qualify or all fail, the highest-ranked eligible unknown is next when allowed. Existing quality checks still apply. Unknown releases keep their label, even when the preferred language is English.
- Interactive search lists preferred matches first, then allowed unknowns, then manual-only releases. Each group retains its score order. This happens before the 100-result limit even when badges are hidden. The displayed catalog language and title are unchanged. A translated edition with an unrelated title might not be found.
- `POST /api/requests`, `audiobooks/search-torrents` and `audiobooks/request-with-torrent` accept optional `preferredLanguage` (one of the nine codes below). Omit to follow the admin default. An existing request's interactive search uses its stored choice. A new manual request starts fresh. Automatic re-requests keep the prior preference.
- [Database](../backend/database.md): nullable `requests.preferred_language` on startup. Existing requests follow the admin default. Downgrading to an older image can drop the column.

## Options

Stored together as JSON in `indexer.release_language` (category `indexer`). Missing or invalid JSON and invalid settings read as defaults. The admin setting needs no seed or migration.

| Field | Default | Effect |
|---|---|---|
| enabled | false | Turn on automatic filtering |
| preferred | region | Follow the current Audible region's language or select en, de, fr, es, it, nl, da, sv or no |
| mode | conservative | Conservative acts on high confidence. Strict also acts on contextual WEB-DK |
| allowUnknown | true | Fall back to releases without actionable evidence, including conflicting markers |
| showIndicators | true | When enabled, show language and manual-only badges in both interactive searches |
| excludedTerms | empty | Up to 1,000 characters, one literal whole phrase per line. Skip even for a preferred language |

## Rules

- Normalize case, Unicode accents and word separators. Remove one occurrence of the requested title, search title and author before checking markers. Handle omitted subtitles and author name order. Extra terms use the same normalized boundaries.
- Recognize English language names as tags, suffixes or next to media markers. Also recognize Unabridged, Deutsch, Hörbuch, Ungekürzt, Français, Livre Audio, Español, Castellano, Italiano, Nederlands, Luisterboek, Dansk, Svenska, Ljudbok, Norsk, Lydbok.
- Only the German format markers permit internal breaks and lost umlauts. Do not join arbitrary words.
- Unabridged suggests English only when no other high-confidence marker is present. For example, `[German] [Unabridged]` identifies German. With both `[German]` and `[English]`, the language stays unknown even if the release also says Unabridged.
- High-confidence clues take precedence over WEB-DK. Conflicting high-confidence languages count as unknown. Audiolibro alone does not distinguish Italian and Spanish. Bare country codes, GER, iNT, dubbed and translated title fragments do not identify a language.
- These are heuristics. Format terms can describe packaging, multilingual releases may contain several tracks and a release may be mislabeled.

Preferred English, unknown allowed, no extra terms:

| Name | Conservative | Strict |
|---|---|---|
| Dune.Ungekuerzt or Dune.Unge k rzt | Skip | Skip |
| Dune.Hörbuch.Deutsch | Skip | Skip |
| Dune [German] [Unabridged] | Skip | Skip |
| Dune.AUDiOBOOK-WEB-DK-2019-CRAViNGS iNT | Allow | Skip |
| Dune.iNT or Dune.64kbps | Allow | Allow |
| The German Girl (requested title) | Allow | Allow |

## Integration

- `search-indexers.processor.ts` filters the entire unblocked set before [ranking](ranking-algorithm.md) and the 100-result limit. Every automatic search, including scheduled retries and next-release searches, uses that set for the winner and fallback list. Settings apply on the next search. Already queued jobs keep their existing candidates.
- Logs include each skipped release and reason. If all are excluded, normal requests wait in `awaiting_search`. Existing cancellation, approval and failed-client chain rules still apply.
- `audiobooks/search-torrents` and `requests/[id]/interactive-search` optionally return `languageHint` (language code or null, confidence, indicators, excluded, reason). No score changes. A question mark marks contextual evidence. Manual only means the language filter would skip it, regardless of other eligibility checks. Ebook routes are unchanged.
- Tests: `npm test -- release-language audiobooks-search.routes`. Isolated UI and grab test with offline fixtures in the [E2E harness](../testing/e2e-harness.md).

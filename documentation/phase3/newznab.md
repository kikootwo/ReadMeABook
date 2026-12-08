# Newznab Backend

**Status:** ✅ Implemented | A Newznab server in place of Prowlarr (an indexer, or an aggregator such as NZBHydra2)

## Overview
Entered in the same URL and API key fields as Prowlarr (`prowlarr_url`, `prowlarr_api_key`); no new setting.

## Key Details
- **Code:** `src/lib/integrations/newznab.ts`, switched to by `ProwlarrService`
- **Detection:** a Prowlarr call gets an HTTP error or a non-Prowlarr reply, and `/api?t=caps` returns `<caps>`
- **URL:** server root, with or without a trailing `/api`
- **Key check:** listing indexers also runs a one-result search, as `caps` needs no key
- **Indexer list:** one usenet indexer, `id: 1`, named by the caps `server title` (else host name)
- **Search:** `/api?t=search&q=&cat=3030,...`; RSS check: same without `q`, category 3030
- **Errors:** `<error description>` (HTTP 200) fails the search
- **Release id:** `id`/`guid` in the item's link, else `newznab:attr guid`, else last segment of `guid`
- **Download link:** `{root}/api?t=get&id={id}`, stored without the key; the fetcher adds it

- **Job name:** without `Content-Disposition`, the release title (SABnzbd and NZBGet)

## Trust rule
`prowlarr-url.ts` accepts, on the configured origin and base path only: `api?t=get&id=` with no other parameter than `apikey`.

## Limits
- Usenet only (SABnzbd or NZBGet); Torznab is not supported
- One server URL; several indexers need an aggregator (e.g. NZBHydra2) or Prowlarr
- Searches and the RSS check count against the indexer's API limits

## Related: [prowlarr.md](prowlarr.md), [download-clients.md](download-clients.md)

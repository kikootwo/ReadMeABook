/**
 * Component: Audiobook Search Filters (title / author / narrator)
 * Documentation: documentation/integrations/audible.md
 */

/** Each name is a query parameter of GET /api/audiobooks/search and an Audible catalog parameter */
export const SEARCH_FILTER_NAMES = ['title', 'author', 'narrator'] as const;

/** Longest title, author or narrator value the search route accepts */
export const SEARCH_FILTER_MAX_LENGTH = 200;

export type SearchFilterName = (typeof SEARCH_FILTER_NAMES)[number];

export type SearchFilters = Partial<Record<SearchFilterName, string>>;

/** Only the three named filters, trimmed; blank and missing ones are left out */
export function readSearchFilters(read: (name: SearchFilterName) => string | null | undefined): SearchFilters {
  const filters: SearchFilters = {};
  for (const name of SEARCH_FILTER_NAMES) {
    const value = read(name)?.trim();
    if (value) filters[name] = value;
  }
  return filters;
}

export function hasSearchFilters(filters: SearchFilters): boolean {
  return Object.keys(readSearchFilters((name) => filters[name])).length > 0;
}

/** Names of the set filters longer than SEARCH_FILTER_MAX_LENGTH (after trimming) */
export function overlongSearchFilters(filters: SearchFilters): SearchFilterName[] {
  const set = readSearchFilters((name) => filters[name]);
  return SEARCH_FILTER_NAMES.filter((name) => (set[name]?.length ?? 0) > SEARCH_FILTER_MAX_LENGTH);
}

/**
 * Catalog request parameters: `keywords` (the trimmed query), then the filters. With no query, a
 * Title filter is also sent as `keywords`: Audible's `title=` alone ranks loose matches high.
 */
export function catalogSearchParams(query: string, filters: SearchFilters): Record<string, string> {
  const set = readSearchFilters((name) => filters[name]);
  const keywords = query.trim() || set.title;
  return { ...(keywords && { keywords }), ...set };
}

/** Query string for GET /api/audiobooks/search without `page`; empty when there is nothing to search for */
export function searchQueryString(query: string, filters: SearchFilters): string {
  const q = query.trim();
  return new URLSearchParams({ ...(q && { q }), ...readSearchFilters((name) => filters[name]) }).toString();
}

/** For logs and messages: `"dune", author "Frank Herbert"` */
export function describeSearch(query: string, filters: SearchFilters): string {
  const q = query.trim();
  const set = readSearchFilters((name) => filters[name]);
  const parts = SEARCH_FILTER_NAMES.filter((name) => set[name]).map((name) => `${name} "${set[name]}"`);
  return [...(q ? [`"${q}"`] : []), ...parts].join(', ');
}

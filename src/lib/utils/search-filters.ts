/**
 * Component: Audiobook Search Filters (title / author / narrator)
 * Documentation: documentation/integrations/audible.md
 */

/** Each name is a query parameter of GET /api/audiobooks/search and an Audible catalog parameter */
export const SEARCH_FILTER_NAMES = ['title', 'author', 'narrator'] as const;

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

/** Catalog request parameters: `keywords` only when the query is non-empty, then the filters */
export function catalogSearchParams(query: string, filters: SearchFilters): Record<string, string> {
  return { ...(query && { keywords: query }), ...readSearchFilters((name) => filters[name]) };
}

/** Query string for GET /api/audiobooks/search without `page`; empty when there is nothing to search for */
export function searchQueryString(query: string, filters: SearchFilters): string {
  return new URLSearchParams({ ...(query && { q: query }), ...readSearchFilters((name) => filters[name]) }).toString();
}

/** For logs and messages: `"dune", author "Frank Herbert"` */
export function describeSearch(query: string, filters: SearchFilters): string {
  const set = readSearchFilters((name) => filters[name]);
  const parts = SEARCH_FILTER_NAMES.filter((name) => set[name]).map((name) => `${name} "${set[name]}"`);
  return [...(query ? [`"${query}"`] : []), ...parts].join(', ');
}

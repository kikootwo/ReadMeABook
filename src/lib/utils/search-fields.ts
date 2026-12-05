/**
 * Component: Audiobook Search Field Filters
 * Documentation: documentation/integrations/audible.md#search-field-filters
 */

/** Each name is both a query parameter of GET /api/audiobooks/search and an Audible catalog parameter */
export const SEARCH_FIELD_NAMES = ['title', 'author', 'narrator'] as const;

export type SearchFieldName = (typeof SEARCH_FIELD_NAMES)[number];

export type SearchFields = Partial<Record<SearchFieldName, string>>;

/** Trimmed values only; blank and missing fields are left out */
export function cleanSearchFields(read: (name: SearchFieldName) => string | null | undefined): SearchFields {
  const fields: SearchFields = {};
  for (const name of SEARCH_FIELD_NAMES) {
    const value = read(name)?.trim();
    if (value) fields[name] = value;
  }
  return fields;
}

export function hasSearchFields(fields: SearchFields): boolean {
  return SEARCH_FIELD_NAMES.some((name) => !!fields[name]);
}

/** For logs and messages: `"dune", author "herbert"` */
export function describeSearch(query: string, fields: SearchFields): string {
  const parts = SEARCH_FIELD_NAMES.filter((name) => fields[name]).map((name) => `${name} "${fields[name]}"`);
  return [...(query ? [`"${query}"`] : []), ...parts].join(', ');
}

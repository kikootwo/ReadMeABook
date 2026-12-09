/**
 * Component: Audiobook Search Filter Helper Tests
 * Documentation: documentation/integrations/audible.md
 */

import { describe, expect, it } from 'vitest';
import { catalogSearchParams, describeSearch, overlongSearchFilters, searchQueryString } from '@/lib/utils/search-filters';

describe('catalogSearchParams', () => {
  it('blank keywords count as absent', () => {
    expect(catalogSearchParams('   ', {})).toEqual({});
    expect(catalogSearchParams(' \t', { author: 'Paolini' })).toEqual({ author: 'Paolini' });
  });

  it('keywords empty and a title set: the title is the keywords too', () => {
    expect(catalogSearchParams('', { title: ' Dune ' })).toEqual({ keywords: 'Dune', title: 'Dune' });
  });

  it('keywords and a title set: the keywords stay', () => {
    expect(catalogSearchParams(' spice ', { title: 'Dune' })).toEqual({ keywords: 'spice', title: 'Dune' });
  });

  it('author or narrator alone gain no keywords', () => {
    expect(catalogSearchParams('', { author: 'Paolini' })).toEqual({ author: 'Paolini' });
    expect(catalogSearchParams('', { narrator: 'Ray Porter', title: '  ' })).toEqual({ narrator: 'Ray Porter' });
  });
});

describe('searchQueryString', () => {
  it('blank keywords and blank filters give an empty string', () => {
    expect(searchQueryString('  ', { title: ' ' })).toBe('');
  });

  it('keywords are trimmed', () => {
    expect(searchQueryString(' dune ', { author: ' Frank Herbert ' })).toBe('q=dune&author=Frank+Herbert');
  });
});

describe('describeSearch', () => {
  it('leaves out blank keywords', () => {
    expect(describeSearch('  ', { author: 'Paolini' })).toBe('author "Paolini"');
  });
});

describe('overlongSearchFilters', () => {
  it('names each filter over 200 characters after trimming', () => {
    expect(overlongSearchFilters({ title: ` ${'a'.repeat(200)} `, author: 'b'.repeat(201) })).toEqual(['author']);
  });
});

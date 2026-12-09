/**
 * Component: Credit Lists Tests
 * Documentation: documentation/frontend/components.md
 */

import { describe, expect, it } from 'vitest';
import { splitCredits, summarizeCredits } from '@/lib/utils/credits';

describe('splitCredits', () => {
  it('keeps a name suffix with its name and each credit as stored', () => {
    expect(splitCredits('Henry Vale, Jr., Ruggero Leò - translator')).toEqual(['Henry Vale, Jr.', 'Ruggero Leò - translator']);
  });

  it('returns nothing for an empty value', () => {
    expect(splitCredits('')).toEqual([]);
    expect(splitCredits(null)).toEqual([]);
  });
});

describe('summarizeCredits', () => {
  it.each([
    ['Ada Marlow', 'Ada Marlow', 0],
    ['Ada Marlow, Ben Ortiz', 'Ada Marlow and Ben Ortiz', 0],
    ['Ada Marlow, Ben Ortiz, Cal Webb', 'Ada Marlow, Ben Ortiz and 1 more', 1],
    ['Ada Marlow, Ben Ortiz, Cal Webb, Dev Rao, Eli Stone', 'Ada Marlow, Ben Ortiz and 3 more', 3],
  ])('%s', (value, text, hidden) => {
    expect(summarizeCredits(value)).toEqual({ text, hidden });
  });

  it('counts a role credit in "and N more" instead of dropping it', () => {
    expect(summarizeCredits('Mara Quill, Ruggero Leò - translator')).toEqual({ text: 'Mara Quill and 1 more', hidden: 1 });
  });

  it('names credits without a role first and counts the rest', () => {
    expect(summarizeCredits('Mara Quill, Henry Vale, Jr., Ruggero Leò - translator, Iris Fenwick')).toEqual({
      text: 'Mara Quill, Henry Vale, Jr. and 2 more',
      hidden: 2,
    });
  });

  it.each(['Smith, John', 'Acme, Inc.', 'Plato, Ada Marlow'])('shows "%s" as stored: a part is not a full name', (value) => {
    expect(summarizeCredits(value)).toEqual({ text: value, hidden: 0 });
  });

  it('shows a single credit, or credits that all carry a role, as stored', () => {
    expect(summarizeCredits('Neil Vance - editor')).toEqual({ text: 'Neil Vance - editor', hidden: 0 });
    expect(summarizeCredits('Neil Vance - editor, Ola Brandt - foreword')).toEqual({ text: 'Neil Vance - editor, Ola Brandt - foreword', hidden: 0 });
  });

  it('summarizes a full cast of ten', () => {
    const cast = 'Ola Brandt, Ben Ortiz, Lena Park, Sam Okafor, Rita Bloom, Dev Anand Rao, Jo March, Eli Stone, Nia Cole, Tess Avery';
    expect(summarizeCredits(cast)).toEqual({ text: 'Ola Brandt, Ben Ortiz and 8 more', hidden: 8 });
  });

  it('returns an empty line for no value', () => {
    expect(summarizeCredits(undefined)).toEqual({ text: '', hidden: 0 });
  });
});

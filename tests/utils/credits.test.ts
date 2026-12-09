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

/** The summary's line and count; `names` + `more` always make up `text` */
const line = (value?: string | null) => {
  const { text, names, more, hidden } = summarizeCredits(value);
  expect(names + more).toBe(text);
  return { text, hidden };
};

describe('summarizeCredits', () => {
  it.each([
    ['Ada Marlow', 'Ada Marlow', 0],
    ['Ada Marlow, Ben Ortiz, Cal Webb', 'Ada Marlow, Ben Ortiz and 1 more', 1],
    ['Ada Marlow, Ben Ortiz, Cal Webb, Dev Rao, Eli Stone', 'Ada Marlow, Ben Ortiz and 3 more', 3],
  ])('%s', (value, text, hidden) => {
    expect(line(value)).toEqual({ text, hidden });
  });

  it('keeps " and N more" apart from the names, so a card can cut the names and never the count', () => {
    expect(summarizeCredits('Ada Marlow, Ben Ortiz, Cal Webb')).toMatchObject({ names: 'Ada Marlow, Ben Ortiz', more: ' and 1 more' });
    expect(summarizeCredits('Ada Marlow')).toMatchObject({ names: 'Ada Marlow', more: '' });
  });

  it.each(['Le Guin, Ursula K.', 'Van Buren, Mary Ann', 'Ada Marlow, Ben Ortiz', 'Mara Quill, Ruggero Leò - translator'])(
    'shows two parts as stored: "%s" may be one "Last, First" name',
    (value) => {
      expect(line(value)).toEqual({ text: value, hidden: 0 });
    }
  );

  it('counts a role credit in "and N more" instead of dropping it', () => {
    expect(line('Mara Quill, Ruggero Leò - translator, Iris Fenwick')).toEqual({ text: 'Mara Quill, Iris Fenwick and 1 more', hidden: 1 });
  });

  it('names credits without a role first and counts the rest', () => {
    expect(line('Mara Quill, Henry Vale, Jr., Ruggero Leò - translator, Iris Fenwick')).toEqual({
      text: 'Mara Quill, Henry Vale, Jr. and 2 more',
      hidden: 2,
    });
  });

  it.each(['Smith, John', 'Acme, Inc.', 'Plato, Ada Marlow, Ben Ortiz'])('shows "%s" as stored: a part is not a full name', (value) => {
    expect(line(value)).toEqual({ text: value, hidden: 0 });
  });

  it('shows a single credit, or credits that all carry a role, as stored', () => {
    expect(line('Neil Vance - editor')).toEqual({ text: 'Neil Vance - editor', hidden: 0 });
    const roles = 'Neil Vance - editor, Ola Brandt - foreword, Ruggero Leò - translator';
    expect(line(roles)).toEqual({ text: roles, hidden: 0 });
  });

  it('summarizes a full cast of ten', () => {
    const cast = 'Ola Brandt, Ben Ortiz, Lena Park, Sam Okafor, Rita Bloom, Dev Anand Rao, Jo March, Eli Stone, Nia Cole, Tess Avery';
    expect(line(cast)).toEqual({ text: 'Ola Brandt, Ben Ortiz and 8 more', hidden: 8 });
  });

  it('returns an empty line for no value', () => {
    expect(line(undefined)).toEqual({ text: '', hidden: 0 });
  });
});

/** The phone line and count; `names` + `more` always make up `text` */
const short = (value?: string | null) => {
  const { text, names, more, hidden } = summarizeCredits(value).short;
  expect(names + more).toBe(text);
  return { text, hidden };
};

describe('summarizeCredits short (phone) line', () => {
  it.each([
    ['Ada Marlow, Ben Ortiz, Cal Webb', 'Ada Marlow and 2 more', 2],
    ['Ada Marlow, Ben Ortiz, Cal Webb, Dev Rao, Eli Stone', 'Ada Marlow and 4 more', 4],
    ['Mara Quill, Henry Vale, Jr., Ruggero Leò - translator, Iris Fenwick', 'Mara Quill and 3 more', 3],
  ])('names one credit and counts the rest: %s', (value, text, hidden) => {
    expect(short(value)).toEqual({ text, hidden });
  });

  it('keeps " and N more" apart from the name', () => {
    expect(summarizeCredits('Ada Marlow, Ben Ortiz, Cal Webb').short).toMatchObject({ names: 'Ada Marlow', more: ' and 2 more' });
  });

  it('summarizes exactly when the main line does: as stored otherwise', () => {
    for (const value of ['Ada Marlow', 'Ada Marlow, Ben Ortiz', 'Le Guin, Ursula K.', 'Smith, John', 'Neil Vance - editor', '']) {
      expect(short(value)).toEqual({ text: value, hidden: 0 });
    }
  });

  it('counts a role credit when only one name has no role', () => {
    const value = 'Mara Quill, Ruggero Leò - translator, Neil Vance - editor';
    expect(line(value)).toEqual({ text: 'Mara Quill and 2 more', hidden: 2 });
    expect(short(value)).toEqual({ text: 'Mara Quill and 2 more', hidden: 2 });
  });
});

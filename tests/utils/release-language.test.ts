/**
 * Component: Release language regression cases (#227)
 * Documentation: documentation/phase3/release-language.md
 */

import { describe, expect, it } from 'vitest';
import { interactiveLanguageResults, releaseLanguageCheck } from '@/lib/utils/release-language';
import {
  defaultReleaseLanguage, parseReleaseLanguage, requestLanguageOptions, type ReleaseLanguageOptions,
} from '@/lib/utils/release-language-settings';

const book = { title: 'Dune', author: 'Frank Herbert' };
const check = (options: Partial<ReleaseLanguageOptions> = {}, request = book) =>
  releaseLanguageCheck({ ...defaultReleaseLanguage, enabled: true, ...options }, 'en', request);

describe('Audiobook release language', () => {
  it('orders matches, unknowns and manual picks before limiting, keeping scores and unknown labels', () => {
    const options = { ...defaultReleaseLanguage, enabled: true };
    const releases = ['Deutsch', 'MP3', 'English', '2004', 'Unabridged'].map((tag, i) =>
      ({ title: 'Dune.' + tag, score: 90 - i }));
    const results = interactiveLanguageResults(releases, options, 'en', book, 5);
    expect(results.map(r => r.score)).toEqual([88, 86, 89, 87, 90]);
    expect(results[2]).toMatchObject({ rank: 3, languageHint: { language: null, excluded: false } });
    expect(results[4]).toMatchObject({ rank: 5, languageHint: { language: 'de', excluded: true } });
    const hidden = interactiveLanguageResults(releases, { ...options, showIndicators: false }, 'en', book, 2);
    expect(hidden.map(r => r.score)).toEqual([88, 86]);
    expect(hidden[0]).not.toHaveProperty('languageHint');
  });

  it('promotes contextual matches only in strict mode and never promotes excluded terms', () => {
    const options = { ...defaultReleaseLanguage, enabled: true, excludedTerms: 'BadGroup' };
    const releases = ['BadGroup.Dansk', 'MP3', 'WEB-DK'].map(title => ({ title }));
    const order = (mode: ReleaseLanguageOptions['mode']) =>
      interactiveLanguageResults(releases, { ...options, mode }, 'da', book, 3).map(r => r.title);
    expect(order('strict')).toEqual(['WEB-DK', 'MP3', 'BadGroup.Dansk']);
    expect(order('conservative')).toEqual(['MP3', 'WEB-DK', 'BadGroup.Dansk']);
  });

  it.each([
    'Ungekürzt', 'Ungekuerzt', 'Ungekurzt', 'Unge kuerzt', 'Unge kürzt', 'Ungeku erzt',
    'Ungek rzt', 'Unge k rzt', 'Unge.Kuerzt', 'Unge_Kuerzt', 'Unge-Kuerzt', 'UNGEKÜRZT',
    'Ungeku\u0308rzt', 'Unge\u00a0kürzt', 'Unge   k   rzt', 'u.n.g.e.k.u.e.r.z.t',
    'Hörbuch', 'Hoerbuch', 'Horbuch', 'H rbuch', 'Hör-Buch', 'Deutsch', 'DEUTSCH',
    '[German]', 'German.MP3', 'German.Ungekuerzt', 'Hörbuch.Deutsch',
  ])('recognizes a German marker in %s', marker => {
    const name = 'Frank Herbert - Dune.' + marker + '.m4b.nzb';
    expect(check()(name)).toMatchObject({ language: 'de', confidence: 'high', excluded: true });
    expect(check({ preferred: 'de' })(name).excluded).toBe(false);
  });

  it.each([
    ['fr', 'French'], ['fr', 'Français'], ['fr', 'Francais'], ['fr', 'Livre Audio'],
    ['fr', 'Livre.Audio'], ['es', 'Spanish'], ['es', 'Castellano'], ['es', 'Español'],
    ['es', 'Espanol'], ['es', 'Español.Audiolibro'], ['it', 'Italian'], ['it', 'Italiano'],
    ['it', 'Audiolibro.Italiano'], ['nl', 'Dutch'], ['nl', 'Nederlands'], ['nl', 'Luisterboek'],
    ['da', 'Danish'], ['da', 'Dansk'], ['sv', 'Swedish'], ['sv', 'Svenska'], ['sv', 'Ljudbok'],
    ['no', 'Norwegian'], ['no', 'Norsk'], ['no', 'Lydbok'], ['no', 'LYDBOK'],
  ] as const)('detects %s via %s', (language, marker) => {
    const name = 'Dune [' + marker + ']';
    expect(check()(name)).toMatchObject({ language, excluded: true });
    expect(check({ preferred: language })(name).excluded).toBe(false);
  });

  it.each([
    'Dune.Unabridged.M4B', 'Dune.[English]', 'Dune (English)', 'Dune - English Edition',
    'Dune.ENGLISH.MP3', 'Dune [Unabridged]', 'Dune_ENGLISH', 'Dune-English-FLAC',
    'Dune (UNABRIDGED)', 'Dune.English.WEB-DK', 'Dune English Audiobook',
    'Dune 2026 English 64kbps', 'Frank Herbert - Dune (English) 2025', 'Dune (English) iNT',
    'Dune English M4A', 'Dune_English_NZB', 'Dune.Unabridged.2019', 'Dune.MP3.ENGLISH',
    'Dune [ENGLISH] [MP3]', 'Dune Unabridged English',
  ])('keeps English %s', title => {
    expect(check({ mode: 'strict', allowUnknown: false })(title)).toMatchObject({ language: 'en', excluded: false });
  });

  it.each([
    'The German Girl', 'German Short Stories for Beginners', 'The French Dispatch', 'English Patient',
    'The Dutch House', 'Danish Pastry', 'Norwegian Wood', 'Italian Lessons', 'The Spanish Love Deception',
    'Learning Deutsch', 'Hörbuch', 'Unabridged', 'Castellano', 'The Swedish Art of Death Cleaning',
    'A French Affair', 'The German', 'Norsk', 'Ljudbok', 'WEB DK', 'Livre Audio',
  ])('protects requested title %s', title => {
    const release = 'Frank.Herbert.' + title.replaceAll(' ', '.') + '.M4B';
    expect(check({ mode: 'strict' }, { ...book, title })(release).language).toBeNull();
  });

  it.each([
    'iNT', 'DK', 'DE', 'IT', 'GER', 'FR', 'ENG', 'DUBBED', 'Audiolibro', 'MULTi',
    'WEB-DKX', 'XWEB-DK', 'Deutschland', 'UngekuerztExtra', 'Hörbuchreihe',
    'Frenchman', 'Germanium', 'MP3.64kbps', '2019.iNT', 'Band.1.Die.Prophezeiung.der.Drachen',
    'Ungekrzt', 'Svenskaren', 'Hörbücher', 'Livre Audios', 'Unabridgedly',
  ])('ignores ambiguous or partial matches: %s', tag => {
    expect(check({ mode: 'strict' })('Dune.' + tag)).toMatchObject({ language: null, excluded: false });
  });

  it('does not use iNT to infer a language in the #227 example', () => {
    const title = 'Andy Smalldam - The One Where Matt is on a Red Planet-AUDiOBOOK-WEB-DK-2019-CRAViNGS iNT';
    expect(check()(title)).toMatchObject({ confidence: 'contextual', language: 'da', excluded: false });
    expect(check({ mode: 'strict' })(title).excluded).toBe(true);
    expect(check({ mode: 'strict', preferred: 'da' })(title).excluded).toBe(false);
    expect(check({ mode: 'strict' })(title.replace('WEB-DK', 'WEB')).language).toBeNull();
  });

  it('protects author and custom title but still sees repeated tags', () => {
    const inspect = releaseLanguageCheck({ ...defaultReleaseLanguage, enabled: true }, 'en',
      { title: 'The German Girl', author: 'David Deutsch', searchTitle: 'Français' });
    expect(inspect('David.Deutsch.The.German.Girl.Français.MP3').language).toBeNull();
    expect(inspect('David.Deutsch.The.German.Girl.[German]').excluded).toBe(true);
  });

  it('protects missing subtitles and reversed author names', () => {
    const inspect = check({}, { title: 'Learn Deutsch: The Complete Course', author: 'Sofia Castellano' });
    expect(inspect('Castellano, Sofia - Learn Deutsch').language).toBeNull();
    expect(inspect('Learn Deutsch [Deutsch]').language).toBe('de');
  });

  it('keeps split markers intact when the catalog includes a middle initial', () => {
    const inspect = check({}, { title: 'Dune', author: 'Frank K. Herbert' });
    expect(inspect('Herbert.Dune.Unge.k.rzt').language).toBe('de');
  });

  it('only overrides the preferred code and respects the admin unknown and exclusion rules', () => {
    const settings = { ...defaultReleaseLanguage, enabled: true, preferred: 'fr', allowUnknown: false, excludedTerms: 'GroupA' };
    const raw = JSON.stringify(settings);
    const inspect = releaseLanguageCheck(requestLanguageOptions(raw, 'de'), 'en', book);
    expect(inspect('Dune.Deutsch').excluded).toBe(false);
    expect(inspect('Dune.Deutsch.GroupA').excluded).toBe(true);
    expect(inspect('Dune.MP3').excluded).toBe(true);
    expect(inspect('Dune.Français').excluded).toBe(true);
    expect(requestLanguageOptions(raw, 'xx')).toEqual(settings);
    expect(requestLanguageOptions(raw, null)).toEqual(settings);
    expect(requestLanguageOptions(null, 'de').enabled).toBe(false);
  });

  it('uses the region language unless overridden', () => {
    const inspect = releaseLanguageCheck({ ...defaultReleaseLanguage, enabled: true }, 'de', book);
    expect(inspect('Dune.Deutsch').excluded).toBe(false);
    expect(inspect('Dune.English').excluded).toBe(true);
  });

  it.each([
    ['de', '[German] [Unabridged]'], ['de', '[Unabridged] [German]'], ['de', 'Deutsch.Unabridged'],
    ['fr', '[French] [Unabridged]'], ['es', '[Spanish] [Unabridged]'], ['it', '[Italian] [Unabridged]'],
    ['nl', '[Dutch] [Unabridged]'], ['da', '[Danish] [Unabridged]'], ['sv', '[Swedish] [Unabridged]'],
    ['no', '[Norwegian] [Unabridged]'],
  ] as const)('prefers %s over the format clue in %s', (language, tags) => {
    for (const mode of ['conservative', 'strict'] as const) {
      const hint = check({ mode })(tags);
      expect(hint).toMatchObject({ language, confidence: 'high', excluded: true });
      expect(hint.indicators).not.toContain('unabridged');
      expect(check({ mode, preferred: language, allowUnknown: false })(tags).excluded).toBe(false);
    }
  });

  it('handles conflicting markers as unknown', () => {
    expect(check()('[German] [English] [Unabridged]')).toMatchObject({ language: null, excluded: false });
    expect(check()('[French] [German] [Unabridged]')).toMatchObject({ language: null, excluded: false });
    expect(check()('Dune [English] [Deutsch]')).toMatchObject({ language: null, excluded: false });
    expect(check({ allowUnknown: false })('Dune [English] [Deutsch]').excluded).toBe(true);
    expect(check({ allowUnknown: false })('Dune').excluded).toBe(true);
  });

  it('matches literal whole phrases outside the requested metadata', () => {
    const inspect = check({ excludedTerms: 'Frank Herbert\nDune\nBad Group\nOther' });
    expect(inspect('Frank.Herbert.Dune.Otherworld').excluded).toBe(false);
    expect(inspect('Dune.bad_group.MP3').excluded).toBe(true);
    expect(inspect('Dune.OTHER').excluded).toBe(true);
  });

  it.each([null, undefined, '', 'bad', '{}', '[]', '{"enabled":"yes"}'])('defaults off for invalid config %s', raw => {
    expect(parseReleaseLanguage(raw)).toEqual(defaultReleaseLanguage);
  });
});

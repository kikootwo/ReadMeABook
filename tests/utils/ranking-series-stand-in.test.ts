/**
 * Component: Ranking Series Stand-In Tests (the catalog series name and number stand in for the author, G3)
 * Documentation: documentation/phase3/match-gates.md
 */

import { describe, expect, it } from 'vitest';
import { rankTorrents } from '@/lib/utils/ranking-algorithm';
import { LANGUAGE_CONFIGS, SupportedLanguage } from '@/lib/constants/language-config';

const MB = 1024 * 1024;

type Book = { title: string; author: string; series?: string; seriesPart?: string; durationMinutes?: number };

/** Rank one release through the real entry point: a Usenet result (no seeder field), a 68-minute episode at about 128 kbps */
function rank(release: string, book: Book, { lang, requireAuthor = true }: { lang?: SupportedLanguage; requireAuthor?: boolean } = {}) {
  const config = lang ? LANGUAGE_CONFIGS[lang] : undefined;
  const [ranked] = rankTorrents(
    [{ indexer: 'X', indexerId: 1, title: release, size: 64 * MB, publishDate: new Date('2025-01-01'), downloadUrl: 'x', guid: 'g' }],
    { durationMinutes: 68, ...book },
    { requireAuthor, stopWords: config?.stopWords, characterReplacements: config?.characterReplacements },
  );
  return { match: ranked.breakdown.matchScore, total: ranked.score, final: ranked.finalScore };
}

/** What automatic search keeps: base and final score both at or over 50 */
const grabbed = (r: { total: number; final: number }) => r.total >= 50 && r.final >= 50;

// The reporter's case: the catalog lists the script writers as authors, the release names the series instead
const LIEBES_CHAOS: Book = { title: 'Liebes-Chaos', author: 'Hartmut Cyriacks, Peter Nissen', series: 'Die drei !!!', seriesPart: '60' };
const REPORTED = 'Die.drei.Ausrufezeichen.060.-.Liebes-Chaos';

// An invented English full-cast drama, credited to its script writers
const LANTERN: Book = { title: 'The Lantern Thief', author: 'Mara Vell, Tobin Quayle', series: 'The Ashgrove Mysteries', seriesPart: '12' };

describe('series stand-in: automatic search accepts a release that names the catalog series and number', () => {
  it('grabs the reported release (de)', () => {
    const result = rank(REPORTED, LIEBES_CHAOS, { lang: 'de' });
    expect(result.match).toBeGreaterThan(0);
    expect(grabbed(result)).toBe(true);
  });

  it('grabs the reported release with the default stop words', () => {
    expect(grabbed(rank(REPORTED, LIEBES_CHAOS))).toBe(true);
  });

  it('grabs an English full-cast episode', () => {
    expect(grabbed(rank('The Ashgrove Mysteries 12 - The Lantern Thief [Full Cast] [MP3]', LANTERN))).toBe(true);
  });

  it('reads the series part the way the volume check does', () => {
    expect(rank(REPORTED, { ...LIEBES_CHAOS, seriesPart: '060' }, { lang: 'de' }).match).toBeGreaterThan(0);
    expect(rank(REPORTED, { ...LIEBES_CHAOS, seriesPart: 'Book 60' }, { lang: 'de' }).match).toBeGreaterThan(0);
    expect(rank('Die drei !!! Folge 60 - Liebes-Chaos', LIEBES_CHAOS, { lang: 'de' }).match).toBeGreaterThan(0);
    expect(rank('Die drei !!! #60 - Liebes-Chaos', LIEBES_CHAOS, { lang: 'de' }).match).toBeGreaterThan(0);
  });

  it('ignores numbers after the catalog number', () => {
    expect(grabbed(rank('Die drei !!! 060 - Liebes-Chaos MP3 128', LIEBES_CHAOS, { lang: 'de' }))).toBe(true);
  });

  it('adds no author score: the match equals the interactive match', () => {
    const automatic = rank(REPORTED, LIEBES_CHAOS, { lang: 'de' }).match;
    expect(automatic).toBeCloseTo(rank(REPORTED, LIEBES_CHAOS, { lang: 'de', requireAuthor: false }).match, 10);
  });
});

describe('series stand-in: automatic search still rejects', () => {
  const rejected = (release: string, book: Book, lang?: SupportedLanguage) => {
    const result = rank(release, book, { lang });
    expect(result.match).toBe(0);
    expect(grabbed(result)).toBe(false);
  };

  it('the right series with the wrong number', () => {
    rejected('Die.drei.Ausrufezeichen.061.-.Liebes-Chaos', LIEBES_CHAOS, 'de');
  });

  it('a year before the catalog number', () => {
    rejected('Die.drei.Ausrufezeichen.2012.060.-.Liebes-Chaos', LIEBES_CHAOS, 'de');
  });

  it('another episode number first, the catalog number later in the name', () => {
    rejected('Die drei !!! 061 - Liebes-Chaos MP3 60', LIEBES_CHAOS, 'de');
    rejected('Die drei !!! 061 - Liebes-Chaos Teil 2 (60 Std)', LIEBES_CHAOS, 'de');
    rejected('Die drei !!! 061 - Liebes-Chaos 60 kbit', LIEBES_CHAOS, 'de');
    rejected('Die.drei.Fragezeichen.129.Das.Geheimnis.der.Burg.Teil.2.German.MP3.128',
      { title: 'Das Geheimnis der Burg (Teil 1)', author: 'Ida Brenner', series: 'Die drei ???', seriesPart: '128' }, 'de');
    rejected('Sherlock.Holmes.Die.Originale.03.Das.gefleckte.Band.German.MP3.12',
      { title: 'Das gefleckte Band', author: 'Arthur Conan Doyle', series: 'Sherlock Holmes', seriesPart: '12' }, 'de');
  });

  it('a series name whose own digit is the catalog number, when the release names another', () => {
    rejected('Phase 2 - Rogue Moon - Book 5', { title: 'Rogue Moon', author: 'Dana Kirk', series: 'Phase 2', seriesPart: '2' });
  });

  it('a sibling series that normalizes the same, when the title is only the series and a number', () => {
    rejected('Die.drei.Fragezeichen.060', { ...LIEBES_CHAOS, title: 'Die drei !!! 60' }, 'de');
    rejected('Die.drei.Fragezeichen.060', { ...LIEBES_CHAOS, title: 'Folge 60' }, 'de');
    rejected('Die.drei.Fragezeichen.060', { ...LIEBES_CHAOS, title: 'Die drei !!! 60' });
  });

  it('a request with no series part', () => {
    rejected(REPORTED, { ...LIEBES_CHAOS, seriesPart: undefined }, 'de');
  });

  it('a series part that is not one number', () => {
    rejected(REPORTED, { ...LIEBES_CHAOS, seriesPart: '59-61' }, 'de');
    rejected(REPORTED, { ...LIEBES_CHAOS, seriesPart: 'Sonderfolge' }, 'de');
  });

  it('a series name with no significant word', () => {
    rejected('Die.drei.Ausrufezeichen.060.-.Liebes-Chaos', { ...LIEBES_CHAOS, series: 'Die !!!' }, 'de');
    rejected('XY.060.-.Liebes-Chaos', { ...LIEBES_CHAOS, series: 'XY' }, 'de');
  });

  it('an author-less release without the series words', () => {
    rejected('Ausrufezeichen.060.-.Liebes-Chaos', LIEBES_CHAOS, 'de');
  });

  it('the English full-cast episode with the wrong number', () => {
    rejected('The Ashgrove Mysteries 13 - The Lantern Thief [Full Cast] [MP3]', LANTERN);
  });

  it('the number only as a year, a bitrate or inside a range', () => {
    rejected('The Ashgrove Mysteries - The Lantern Thief 2012 [MP3]', LANTERN);
    rejected('The Ashgrove Mysteries - The Lantern Thief 12 kbps [MP3]', LANTERN);
    rejected('The Ashgrove Mysteries 10-14 - The Lantern Thief [MP3]', LANTERN);
  });

  it('when the catalog has no series name', () => {
    rejected(REPORTED, { ...LIEBES_CHAOS, series: undefined }, 'de');
  });
});

describe('series stand-in: other searches and releases score as before', () => {
  it('leaves interactive search listing everything', () => {
    expect(rank('Die.drei.Ausrufezeichen.061.-.Liebes-Chaos', LIEBES_CHAOS, { lang: 'de', requireAuthor: false }).match).toBeGreaterThan(0);
  });

  it('keeps the score of a release that names the author', () => {
    const named = 'Hartmut Cyriacks - Die drei !!! 60 - Liebes-Chaos [MP3]';
    const withSeries = rank(named, LIEBES_CHAOS, { lang: 'de' });
    const withoutSeries = rank(named, { ...LIEBES_CHAOS, series: undefined, seriesPart: undefined }, { lang: 'de' });
    expect(withSeries.match).toBeGreaterThan(0);
    expect(withSeries).toEqual(withoutSeries);
  });
});

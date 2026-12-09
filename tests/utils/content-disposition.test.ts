/**
 * Component: Attachment Content-Disposition header tests
 * Documentation: documentation/backend/services/auth.md
 */

import { describe, expect, it } from 'vitest';
import { attachmentDisposition } from '@/lib/utils/content-disposition';

const ATTR_CHAR_OR_PCT = /^(?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-F]{2})+$/;

/** Splits the header into its two names; fails the test if the shape is not the expected one */
function parse(value: string): { fallback: string; encoded: string; name: string } {
  const match = /^attachment; filename="([^"]*)"; filename\*=UTF-8''(\S+)$/.exec(value);
  expect(match, value).not.toBeNull();
  const [, fallback, encoded] = match!;
  return { fallback, encoded, name: decodeURIComponent(encoded) };
}

/** Like parse, but a header without filename* is accepted: its name is the fallback */
function parseEither(value: string): { fallback: string; encoded: string | null } {
  const match = /^attachment; filename="([^"]*)"(?:; filename\*=UTF-8''(\S+))?$/.exec(value);
  expect(match, value).not.toBeNull();
  return { fallback: match![1], encoded: match![2] ?? null };
}

function expectSafeFallback(fallback: string) {
  expect(fallback).toMatch(/^[\x20-\x7E]+$/);
  expect(fallback).not.toMatch(/["\\<>:/|?*]/);
}

describe('attachmentDisposition', () => {
  it("gives a plain title's header unchanged from before the fix, with no filename*", () => {
    expect(attachmentDisposition('The Book', '.m4b')).toBe('attachment; filename="The Book.m4b"');
    expect(attachmentDisposition("Ender's Game (Book 1)", '.zip')).toBe(`attachment; filename="Ender's Game (Book 1).zip"`);
  });

  it('drops a zero-width space from the name before either form is built', () => {
    expect(attachmentDisposition('The Name​ of the Wind', '.m4b')).toBe('attachment; filename="The Name of the Wind.m4b"');
    expect(attachmentDisposition('Мастер​ и Маргарита', '.m4b')).toBe(
      `attachment; filename="download.m4b"; filename*=UTF-8''${encodeURIComponent('Мастер и Маргарита.m4b')}`
    );
  });

  const titles: Array<[string, string, string]> = [
    ['a typographic apostrophe', 'The Hitchhiker’s Guide', "The Hitchhiker's Guide"],
    ['an en dash and an ellipsis', 'Dune – Part One…', 'Dune - Part One...'],
    ['Polish letters', 'Zażółć gęślą jaźń', 'Zazolc gesla jazn'],
    ['Western European accents', 'Ägypten Die Reise', 'Agypten Die Reise'],
    ['Cyrillic only', 'Мастер и Маргарита', 'download'],
    ['Japanese only', '吾輩は猫である', 'download'],
    ['a Latin title with a Cyrillic word', 'Anna’s Сказки', "Anna's"],
    ['typographic double quotes', '“Hello” Stories', 'Hello Stories'],
  ];

  it.each(titles)('carries %s in filename* and an ASCII look-alike in filename', (_label, title, fallbackBase) => {
    for (const ext of ['.m4b', '.zip']) {
      const value = attachmentDisposition(title, ext);
      const { fallback, encoded, name } = parse(value);
      expect(name).toBe(`${title}${ext}`);
      expect(encoded).toMatch(ATTR_CHAR_OR_PCT);
      expect(fallback).toBe(`${fallbackBase}${ext}`);
      expectSafeFallback(fallback);
      expect(() => new Headers({ 'Content-Disposition': value })).not.toThrow();
    }
  });

  it("percent-encodes ' ( ) * in filename*, which are not attr-char", () => {
    const { encoded, name } = parse(attachmentDisposition("Ender's Game (Book 1) *Special*", '.mp3'));
    expect(encoded).toBe("Ender%27s%20Game%20%28Book%201%29%20%2ASpecial%2A.mp3");
    expect(name).toBe("Ender's Game (Book 1) *Special*.mp3");
  });

  it('names an empty title download', () => {
    expect(attachmentDisposition('', '.m4b')).toBe('attachment; filename="download.m4b"');
  });

  it('keeps a 200-character title whole and drops a surrogate half left by a cut', () => {
    const long = `${'A Very Long Saga of Many Volumes and Chapters '.repeat(5)}`.slice(0, 199) + '\uD83D';
    expect(attachmentDisposition(long, '.m4b')).toBe(`attachment; filename="${long.slice(0, 199).trim()}.m4b"`);
  });

  it('gives a valid header and a safe fallback whatever the title holds', () => {
    const pools = [
      ' !#$%&()+,-.;=@[]^_`{}~09AZaz',
      '"\\<>:/|?*\'',
      Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('') + '\x7F',
      'ÀÉÎÕÜßæøåÿ\u00A0\u00AD',
      'ąćęłńóśźżŁĐđ',
      '‘’‚‛“”„‟–—―…″«»',
      'АБВгдежЖЯ',
      'αβγΩ',
      'あいうアイウ漢字',
      '＂＼＜＞：／｜？＊Ａｚ１',
      '\u0301\u0308\u200B\uFEFF\u2028\u2029',
      '\uD83D\uDE00\uD83D\uDCDA',
      '\uD800\uDFFF',
    ];
    let seed = 653;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = (text: string) => text[Math.floor(random() * text.length)];

    for (let i = 0; i < 2000; i++) {
      const length = 1 + Math.floor(random() * 40);
      let title = '';
      for (let j = 0; j < length; j++) title += pick(pools[Math.floor(random() * pools.length)]);

      const value = attachmentDisposition(title, '.m4b');
      expect(() => new Headers({ 'Content-Disposition': value }), JSON.stringify(title)).not.toThrow();
      const { fallback, encoded } = parseEither(value);
      if (encoded !== null) {
        expect(encoded).toMatch(ATTR_CHAR_OR_PCT);
        expect(decodeURIComponent(encoded)).not.toBe(fallback);
        expect(decodeURIComponent(encoded)).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      }
      expectSafeFallback(fallback);
      expect(fallback.endsWith('.m4b')).toBe(true);
      expect(fallback.length).toBeGreaterThan('.m4b'.length);
    }
  });
});

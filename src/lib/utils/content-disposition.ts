/**
 * Component: Attachment Content-Disposition header (RFC 6266)
 * Documentation: documentation/backend/services/auth.md
 */

const DEFAULT_NAME = 'download';

// Letters that NFKD does not split into an ASCII letter and a mark
const LETTERS: Record<string, string> = {
  'ß': 'ss', 'Æ': 'AE', 'æ': 'ae', 'Œ': 'OE', 'œ': 'oe', 'Ø': 'O', 'ø': 'o', 'Ł': 'L', 'ł': 'l',
  'Đ': 'D', 'đ': 'd', 'Ð': 'D', 'ð': 'd', 'Þ': 'Th', 'þ': 'th', 'ı': 'i', 'Ħ': 'H', 'ħ': 'h',
};
const LETTER_PATTERN = new RegExp(`[${Object.keys(LETTERS).join('')}]`, 'g');

// Single quotes and dashes keep their look; typographic double quotes go, like '"' does
const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032\u00B4]/g;
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g;
const DASHES = /[\u2010-\u2015\u2212]/g;

// Reserved file name characters, the same set the download route removes from titles
const RESERVED = /[<>:"/\\|?*]/g;
const NOT_PRINTABLE_ASCII = /[^\x20-\x7E]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Printable ASCII only, with no quote, backslash or reserved character; may be empty */
function toAscii(text: string): string {
  return text
    .replace(LETTER_PATTERN, (letter) => LETTERS[letter])
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '')
    .replace(DASHES, '-')
    .normalize('NFKD')
    .replace(NOT_PRINTABLE_ASCII, '')
    .replace(RESERVED, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * UTF-8 percent-encoding for a `filename*` value: only RFC 5987 attr-char characters stay as
 * they are. encodeURIComponent also leaves ' ( ) * alone, which are not attr-char.
 */
function encodeExtValue(text: string): string {
  return encodeURIComponent(text).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * `attachment; filename="<ASCII name>"; filename*=UTF-8''<UTF-8 name>` for a file called
 * `baseName` + `extension`. Every character of the value is printable ASCII, so it is a valid
 * header value whatever the name holds. Clients that read `filename*` get the name as it is;
 * the others get an ASCII look-alike (`download` when nothing readable is left).
 */
export function attachmentDisposition(baseName: string, extension: string): string {
  const name = baseName.replace(LONE_SURROGATE, '').trim() || DEFAULT_NAME;
  const ext = extension.replace(LONE_SURROGATE, '');
  const asciiBase = toAscii(name);
  const fallback = `${/[A-Za-z0-9]/.test(asciiBase) ? asciiBase : DEFAULT_NAME}${toAscii(ext)}`;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeExtValue(name + ext)}`;
}

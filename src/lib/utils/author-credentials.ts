/**
 * Component: Author Credentials (ranking author matching helper)
 * Documentation: documentation/phase3/ranking-algorithm.md
 */

/**
 * Titles and degrees Audible appends after an author's name. A release is
 * named after the person, never after the degree, so a request whose author
 * reads "Matthew Walker PhD" has to match "Matthew Walker" (#720).
 */
const AUTHOR_CREDENTIALS = new Set([
  'phd', 'md', 'dds', 'dmd', 'dvm', 'edd', 'psyd', 'mph', 'jr', 'sr', 'ii', 'iii', 'iv',
]);

/**
 * Drop the credentials written after an author's name, in the trailing form
 * ("Matthew Walker PhD") and the comma form ("Matthew Walker, PhD"). The
 * separator in front of a dropped one goes with it, so what is left reads
 * like a list of names: "Walker, PhD, Smith" becomes "Walker, Smith".
 */
export function stripAuthorCredentials(author: string): string {
  return author
    .replace(/\s+/g, ' ')
    .split(/(\s+|,)/)
    .filter((token) => {
      if (token.trim() === '') return true;
      return !AUTHOR_CREDENTIALS.has(token.toLowerCase().replace(/\./g, ''));
    })
    .join('')
    .replace(/[\s,]+$/, '');
}

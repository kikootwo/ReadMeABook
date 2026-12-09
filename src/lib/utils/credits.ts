/**
 * Component: Credit Lists (authors, narrators)
 * Documentation: documentation/frontend/components.md
 *
 * Audible author and narrator fields are one stored string: comma-separated names, some with a
 * role after " - " ("Terry Pratchett, Ben Aaronovitch - introduction"). Cards show a short line;
 * the stored string itself is the full form, shown as it is.
 */

/** A part that belongs to the name before it ("Martin Luther King, Jr.") */
const NAME_SUFFIX = /^(jr|sr|ii|iii|iv|phd|md)\.?$/i;
/** A role after the name: "Ben Aaronovitch - introduction" */
const ROLE = /\s+-\s+.+$/;
/** Names shown before "and N more" */
const SHOWN = 2;

export interface CreditSummary {
  /** "A", "A and B", "A, B and N more", or the stored string when it can't be split safely */
  text: string;
  /** Credits the text leaves out (the "N more"); 0 when nothing is left out */
  hidden: number;
}

/** The stored string's credits, a name suffix kept with its name; each credit as stored */
export function splitCredits(value?: string | null): string[] {
  const credits: string[] = [];
  for (const part of (value ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    if (credits.length > 0 && NAME_SUFFIX.test(part.replace(ROLE, ''))) credits[credits.length - 1] += `, ${part}`;
    else credits.push(part);
  }
  return credits;
}

/**
 * The card line for a stored author or narrator string. It names up to two credits without a
 * role and counts every other credit (role credits included) as "and N more". It summarizes only
 * when every credit reads as a full name (has a space), so "Smith, John" or "Acme, Inc." show as
 * stored; a single credit, or credits that all carry a role, also show as stored.
 */
export function summarizeCredits(value?: string | null): CreditSummary {
  const stored = (value ?? '').trim();
  const credits = splitCredits(stored);
  const names = credits.map((credit) => credit.replace(ROLE, '').trim());
  if (credits.length < 2 || names.some((name) => !/\s/.test(name))) return { text: stored, hidden: 0 };

  const shown = names.filter((name, i) => name === credits[i]).slice(0, SHOWN);
  if (shown.length === 0) return { text: stored, hidden: 0 };

  const hidden = credits.length - shown.length;
  if (hidden === 0) return { text: `${shown[0]} and ${shown[1]}`, hidden };
  return { text: `${shown.join(', ')} and ${hidden} more`, hidden };
}

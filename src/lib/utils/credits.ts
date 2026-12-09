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

export interface CreditLine {
  /** `names` + `more`: "A, B and N more", or the stored string when nothing is left out */
  text: string;
  /** The names shown: "A, B" (or the stored string); a card may cut this part */
  names: string;
  /** " and N more", or "" when nothing is left out; a card never cuts this part */
  more: string;
  /** Credits the text leaves out (the "N more"); 0 when nothing is left out */
  hidden: number;
}

export interface CreditSummary extends CreditLine {
  /** The phone line: the first name shown and the count of the rest ("A and N more"); as stored when nothing is left out */
  short: CreditLine;
}

const line = (names: string[], total: number): CreditLine => {
  const hidden = total - names.length;
  const more = ` and ${hidden} more`;
  return { text: `${names.join(', ')}${more}`, names: names.join(', '), more, hidden };
};

const asStored = (stored: string): CreditSummary => {
  const whole: CreditLine = { text: stored, names: stored, more: '', hidden: 0 };
  return { ...whole, short: whole };
};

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
 * The card line for a stored author or narrator string. With three or more credits it names up
 * to two credits without a role and counts every other credit (role credits included) as
 * "and N more". Anything else shows as stored: one or two credits (two parts may be one
 * "Last, First" name: "Le Guin, Ursula K."), a part that is not a full name (no space: "Smith,
 * John", "Acme, Inc."), or credits that all carry a role. `short` names one credit instead of two
 * (phones); it summarizes exactly when the main line does.
 */
export function summarizeCredits(value?: string | null): CreditSummary {
  const stored = (value ?? '').trim();
  const credits = splitCredits(stored);
  const names = credits.map((credit) => credit.replace(ROLE, '').trim());
  if (credits.length <= SHOWN || names.some((name) => !/\s/.test(name))) return asStored(stored);

  const shown = names.filter((name, i) => name === credits[i]).slice(0, SHOWN);
  if (shown.length === 0) return asStored(stored);

  return { ...line(shown, credits.length), short: line(shown.slice(0, 1), credits.length) };
}

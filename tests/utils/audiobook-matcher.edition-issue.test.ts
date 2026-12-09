/**
 * Component: Audiobook Matcher Tests, issue state of a card owned through another edition (#639)
 * Documentation: documentation/integrations/audible.md
 *
 * A report from such a card is recorded against the book linked to the library item (else the book
 * with the item's ASIN), so the card shows "issue reported" when that book has an open issue: through
 * a merged edition or a works sibling. The item's own card shows an open issue on the book linked to
 * its item too (a report from it lands there). The real issue query runs against a small fake of open issues
 * that applies its filters, in the one query the matcher makes.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

type OpenIssueBook = { audibleAsin: string | null; absItemId?: string | null; plexGuid?: string | null };
type InFilter = { in: string[] };
type IssueWhere = { audiobook: { audibleAsin?: InFilter; OR?: Array<{ audibleAsin?: InFilter; absItemId?: InFilter; plexGuid?: InFilter }> } };

const prismaMock = { ...createPrismaMock(), reportedIssue: { findMany: vi.fn() } };
const siblingsMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({
  RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('@/lib/services/works.service', () => ({ getSiblingAsins: siblingsMock }));

const { enrichAudiobooksWithMatches } = await import('@/lib/utils/audiobook-matcher');

const CARD = 'B0CARDED01';
const HELD = 'B0LIBRARY1';
const REQUESTED = 'B0REQUEST1';
const GUID = 'library-item-1';
const card = { asin: CARD, title: 'Card Title', author: 'Card Author' };
let library: Array<{ asin: string; plexGuid: string; plexRatingKey: null; title: string; author: string }>;
let openIssues: OpenIssueBook[];

/** plexLibrary.findMany answering both query shapes the matcher uses (ASIN OR guid, ASIN in list) */
function libraryLookup(args: { where: { OR?: Array<{ asin?: string }>; asin?: { in: string[] } } }) {
  const wanted = args.where.asin?.in ?? (args.where.OR ?? []).map((c) => c.asin).filter(Boolean);
  return Promise.resolve(library.filter((item) => wanted.includes(item.asin)));
}

/** reportedIssue.findMany over the open issues: audiobook filter is one ASIN `in`, or an OR of ASIN/guid `in`s */
function issueLookup({ where }: { where: IssueWhere }) {
  const clauses = where.audiobook.OR ?? [where.audiobook];
  const hit = (b: OpenIssueBook) => clauses.some((c) =>
    (!!b.audibleAsin && !!c.audibleAsin?.in.includes(b.audibleAsin)) ||
    (!!b.absItemId && !!c.absItemId?.in.includes(b.absItemId)) ||
    (!!b.plexGuid && !!c.plexGuid?.in.includes(b.plexGuid)));
  return Promise.resolve(openIssues.filter(hit).map((audiobook) => ({ audiobook: { absItemId: null, plexGuid: null, ...audiobook } })));
}

const byEdition = () => new Map([[CARD, [HELD]]]);

beforeEach(() => {
  vi.clearAllMocks();
  library = [{ asin: HELD, plexGuid: GUID, plexRatingKey: null, title: 'Library Title', author: 'Library Author' }];
  openIssues = [];
  prismaMock.plexLibrary.findMany.mockImplementation(libraryLookup);
  prismaMock.audiobook.findMany.mockResolvedValue([]);
  prismaMock.reportedIssue.findMany.mockImplementation(issueLookup);
  siblingsMock.mockResolvedValue(new Map());
});

describe('enrichAudiobooksWithMatches: issue state of a card owned through another edition', () => {
  it('the book with the merged edition ASIN has an open issue: the card shows it', async () => {
    openIssues = [{ audibleAsin: HELD }];

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1', byEdition());

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, plexGuid: GUID, hasReportedIssue: true });
  });

  it('a works sibling in the library has an open issue: the card shows it', async () => {
    siblingsMock.mockImplementation(async (asins: string[]) => new Map(asins.filter((a) => a === CARD).map((a) => [a, [HELD]])));
    openIssues = [{ audibleAsin: HELD }];

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1');

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, plexGuid: GUID, hasReportedIssue: true });
  });

  it('the book linked to the library item (another ASIN) has an open issue: the card shows it', async () => {
    openIssues = [{ audibleAsin: REQUESTED, absItemId: GUID }];

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1', byEdition());

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, plexGuid: GUID, hasReportedIssue: true });
    expect(prismaMock.reportedIssue.findMany).toHaveBeenCalledTimes(1);
  });

  it('a works sibling whose library item has a linked book (Plex link) with an open issue: the card shows it', async () => {
    siblingsMock.mockImplementation(async (asins: string[]) => new Map(asins.filter((a) => a === CARD).map((a) => [a, [HELD]])));
    openIssues = [{ audibleAsin: REQUESTED, plexGuid: GUID }];

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1');

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, hasReportedIssue: true });
  });

  it('a lowercase library ASIN: an issue on the book stored in capitals shows on the card', async () => {
    library = [{ ...library[0], asin: HELD.toLowerCase() }];
    openIssues = [{ audibleAsin: HELD }];

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1', new Map([[CARD, [HELD.toLowerCase()]]]));

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, hasReportedIssue: true });
  });

  it('no open issue on the library item: the card shows none', async () => {
    openIssues = [{ audibleAsin: REQUESTED, absItemId: 'another-item' }];

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1', byEdition());

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, hasReportedIssue: false });
    expect(result).not.toHaveProperty('libraryAsin');
  });

  it("the item's own card: an open issue on the book linked to it (another ASIN) shows, in the one query", async () => {
    openIssues = [{ audibleAsin: REQUESTED, absItemId: GUID }];

    const [own, edition] = await enrichAudiobooksWithMatches([{ asin: HELD, title: 'Library Title', author: 'Library Author' }, card], 'user-1', byEdition());

    expect(own).toMatchObject({ asin: HELD, isAvailable: true, plexGuid: GUID, hasReportedIssue: true });
    expect(edition).toMatchObject({ asin: CARD, hasReportedIssue: true });
    expect(prismaMock.reportedIssue.findMany).toHaveBeenCalledTimes(1);
  });

  it("the item's own card: an issue linked to another library item does not show", async () => {
    openIssues = [{ audibleAsin: REQUESTED, plexGuid: 'another-item' }];

    const [own] = await enrichAudiobooksWithMatches([{ asin: HELD, title: 'Library Title', author: 'Library Author' }], 'user-1');

    expect(own).toMatchObject({ asin: HELD, isAvailable: true, hasReportedIssue: false });
  });

  it('a card not in the library keeps its own issue state only', async () => {
    openIssues = [{ audibleAsin: HELD, absItemId: GUID }];

    const [result] = await enrichAudiobooksWithMatches([{ asin: 'B0OTHER001', title: 'Other', author: 'Other' }], 'user-1');

    expect(result).toMatchObject({ isAvailable: false, hasReportedIssue: false });
  });
});

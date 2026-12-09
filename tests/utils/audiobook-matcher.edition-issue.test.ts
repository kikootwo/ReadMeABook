/**
 * Component: Audiobook Matcher Tests, issue state of a card owned through another edition (#639)
 * Documentation: documentation/integrations/audible.md
 *
 * A report from such a card is recorded against the library item's ASIN, so the card shows
 * "issue reported" when that ASIN has an open issue: through a merged edition or a works sibling.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const siblingsMock = vi.hoisted(() => vi.fn());
const openIssuesMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({
  RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('@/lib/services/works.service', () => ({ getSiblingAsins: siblingsMock }));
vi.mock('@/lib/services/reported-issue.service', () => ({ getOpenIssuesByAsins: openIssuesMock }));

const { enrichAudiobooksWithMatches } = await import('@/lib/utils/audiobook-matcher');

const CARD = 'B0CARDED01';
const HELD = 'B0LIBRARY1';
const LIBRARY = [{ asin: HELD, plexGuid: 'library-item-1', plexRatingKey: null, title: 'Library Title', author: 'Library Author' }];
const card = { asin: CARD, title: 'Card Title', author: 'Card Author' };

/** plexLibrary.findMany answering both query shapes the matcher uses (ASIN OR guid, ASIN in list) */
function libraryLookup(args: { where: { OR?: Array<{ asin?: string }>; asin?: { in: string[] } } }) {
  const wanted = args.where.asin?.in ?? (args.where.OR ?? []).map((c) => c.asin).filter(Boolean);
  return Promise.resolve(LIBRARY.filter((item) => wanted.includes(item.asin)));
}

/** Open issues on the given ASINs, answered only for the ASINs asked about */
const openIssuesOn = (withIssue: string[]) => async (asins: string[]) => new Set(asins.filter((a) => withIssue.includes(a)));

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.plexLibrary.findMany.mockImplementation(libraryLookup);
  prismaMock.audiobook.findMany.mockResolvedValue([]);
  siblingsMock.mockResolvedValue(new Map());
  openIssuesMock.mockImplementation(openIssuesOn([]));
});

describe('enrichAudiobooksWithMatches: issue state of a card owned through another edition', () => {
  it('a merged edition in the library has an open issue: the card shows it', async () => {
    openIssuesMock.mockImplementation(openIssuesOn([HELD]));

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1', new Map([[CARD, [HELD]]]));

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, plexGuid: 'library-item-1', hasReportedIssue: true });
  });

  it('a works sibling in the library has an open issue: the card shows it', async () => {
    siblingsMock.mockImplementation(async (asins: string[]) => new Map(asins.filter((a) => a === CARD).map((a) => [a, [HELD]])));
    openIssuesMock.mockImplementation(openIssuesOn([HELD]));

    const [result] = await enrichAudiobooksWithMatches([card], 'user-1');

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, plexGuid: 'library-item-1', hasReportedIssue: true });
  });

  it('no open issue on the library edition: the card shows none', async () => {
    const [result] = await enrichAudiobooksWithMatches([card], 'user-1', new Map([[CARD, [HELD]]]));

    expect(result).toMatchObject({ asin: CARD, isAvailable: true, hasReportedIssue: false });
    expect(result).not.toHaveProperty('libraryAsin');
  });

  it('a card not in the library keeps its own issue state only', async () => {
    openIssuesMock.mockImplementation(openIssuesOn([HELD]));

    const [result] = await enrichAudiobooksWithMatches([{ asin: 'B0OTHER001', title: 'Other', author: 'Other' }], 'user-1');

    expect(result).toMatchObject({ isAvailable: false, hasReportedIssue: false });
  });
});

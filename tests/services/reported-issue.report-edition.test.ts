/**
 * Component: Reported Issue Report Tests (card owned through another edition, #639)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * One rule: the issue is recorded against the book the scanner linked to the card's library item
 * first (so a replace finds its request), whether the item matches the card's own ASIN or the card
 * links it by `plexGuid` (owned through another edition). With no linked book: the card's own ASIN
 * book (found or created) for an own-ASIN match; else the book with the item's ASIN (matched
 * ignoring case, else created with the item's details, never the card's). An unknown item, or one
 * with neither a linked book nor an ASIN, gets the usual 404.
 * The audiobooks and reported_issues tables are small in-memory fakes that apply the query filters,
 * the request-count filter and the ordering they are given.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

type Req = { type: string; deletedAt: Date | null };
type Book = { id: string; audibleAsin: string | null; absItemId: string | null; plexGuid: string | null; title: string; author: string; createdAt: Date; requests: Req[] };
type Issue = { id: string; audiobookId: string; status: string };
type OrderBy = { createdAt: 'asc' | 'desc' };

const prismaMock = { ...createPrismaMock(), reportedIssue: { findFirst: vi.fn(), create: vi.fn() } };
const audibleServiceMock = vi.hoisted(() => ({ getAudiobookDetails: vi.fn() }));
const jobQueueMock = vi.hoisted(() => ({ addNotificationJob: vi.fn() }));
const findPlexMatchMock = vi.hoisted(() => vi.fn());
const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => loggerMock } }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => audibleServiceMock }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));

const { reportIssue } = await import('@/lib/services/reported-issue.service');

const CARD_ASIN = 'B0CARDED01';
const LIBRARY_ASIN = 'B0LIBRARY1';
const REQUESTED_ASIN = 'B0REQUEST1';
const LIBRARY_GUID = 'library-item-1';
const CARD = { title: 'Card Title', author: 'Card Author', coverArtUrl: 'https://m.media-amazon.com/images/I/card._SL500_.jpg', plexGuid: LIBRARY_GUID };
const LIBRARY_ITEM = { plexGuid: LIBRARY_GUID, asin: LIBRARY_ASIN, title: 'Library Title', author: 'Library Author' };

let books: Book[];
let issues: Issue[];

const LIVE: Req[] = [{ type: 'audiobook', deletedAt: null }];

function book(id: string, fields: Partial<Book>): Book {
  return { id, audibleAsin: null, absItemId: null, plexGuid: null, title: `Title ${id}`, author: `Author ${id}`, createdAt: new Date('2026-01-01'), requests: [], ...fields };
}

/** Rows in the given order; with none, as stored (an unordered query promises nothing) */
function ordered(rows: Book[], orderBy?: OrderBy) {
  if (!orderBy) return rows;
  const dir = orderBy.createdAt === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => dir * (a.createdAt.getTime() - b.createdAt.getTime()));
}

/** `_count.requests` with the `where` it was given (field equality, e.g. type and deletedAt: null) */
function countRequests(b: Book, where?: Partial<Req>) {
  return b.requests.filter((r) => Object.entries(where ?? {}).every(([k, v]) => r[k as keyof Req] === v)).length;
}

/** audibleAsin filter: a plain value (exact) or { equals, mode: 'insensitive' } */
function asinMatches(row: Book, filter: string | { equals: string; mode?: string }) {
  if (typeof filter === 'string') return row.audibleAsin === filter;
  return filter.mode === 'insensitive' ? row.audibleAsin?.toLowerCase() === filter.equals.toLowerCase() : row.audibleAsin === filter.equals;
}

/** The row as the database returns it (the requests are only for the fake's _count) */
function stored(b: Book) {
  const row: Partial<Book> = { ...b };
  delete row.requests;
  return row;
}
const createdBooks = () => books.filter((b) => b.id.startsWith('new-'));

beforeEach(() => {
  vi.clearAllMocks();
  books = [];
  issues = [];
  findPlexMatchMock.mockResolvedValue(null);
  prismaMock.plexLibrary.findUnique.mockResolvedValue(LIBRARY_ITEM);
  audibleServiceMock.getAudiobookDetails.mockResolvedValue(null);
  prismaMock.audiobook.findFirst.mockImplementation(async ({ where, orderBy }: { where: { audibleAsin: string | { equals: string; mode?: string } }; orderBy?: OrderBy }) => {
    const row = ordered(books.filter((b) => asinMatches(b, where.audibleAsin)), orderBy)[0];
    return row ? stored(row) : null;
  });
  prismaMock.audiobook.findMany.mockImplementation(async ({ where, orderBy, include }: {
    where: { OR: Array<{ absItemId?: string; plexGuid?: string }> };
    orderBy?: OrderBy;
    include: { _count: { select: { requests: { where?: Partial<Req> } } } };
  }) =>
    ordered(books.filter((b) => where.OR.some((c) => (c.absItemId !== undefined && b.absItemId === c.absItemId) || (c.plexGuid !== undefined && b.plexGuid === c.plexGuid))), orderBy)
      .map((b) => ({ ...stored(b), _count: { requests: countRequests(b, include._count.select.requests.where) } }))
  );
  prismaMock.audiobook.create.mockImplementation(async ({ data }: { data: Partial<Book> }) => {
    const row = book(`new-${books.length + 1}`, data);
    books.push(row);
    return stored(row);
  });
  prismaMock.reportedIssue.findFirst.mockImplementation(async ({ where }: { where: { audiobookId: string; status: string } }) =>
    issues.find((i) => i.audiobookId === where.audiobookId && i.status === where.status) ?? null
  );
  prismaMock.reportedIssue.create.mockImplementation(async ({ data }: { data: { audiobookId: string } }) => {
    const issue = { id: `issue-${issues.length + 1}`, audiobookId: data.audiobookId, status: 'open' };
    issues.push(issue);
    return { ...issue, reporter: { plexUsername: 'u' } };
  });
  jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
});

describe('reportIssue: the library item has a linked book (delivered through a request for another ASIN)', () => {
  it('records the issue on the linked book and creates no book', async () => {
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered', status: 'open' })]);
    expect(createdBooks()).toEqual([]);
  });

  it('finds a book linked through plexGuid (Plex) as well as absItemId (Audiobookshelf)', async () => {
    books.push(book('plex-linked', { audibleAsin: REQUESTED_ASIN, plexGuid: LIBRARY_GUID }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'plex-linked' })]);
    expect(createdBooks()).toEqual([]);
  });

  it('prefers the linked book that has a request that is not deleted over an older one without', async () => {
    books.push(book('older-bare', { audibleAsin: LIBRARY_ASIN, absItemId: LIBRARY_GUID, createdAt: new Date('2025-01-01') }));
    books.push(book('requested', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, createdAt: new Date('2026-02-01'), requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'requested' })]);
  });

  it('takes the oldest linked book when none has a request that is not deleted', async () => {
    books.push(book('newer', { audibleAsin: REQUESTED_ASIN, plexGuid: LIBRARY_GUID, createdAt: new Date('2026-03-01') }));
    books.push(book('oldest', { audibleAsin: 'B0EARLIER1', absItemId: LIBRARY_GUID, createdAt: new Date('2025-06-01') }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'oldest' })]);
  });

  it('uses the linked book over a book with the item ASIN', async () => {
    books.push(book('bare-lib', { audibleAsin: LIBRARY_ASIN, createdAt: new Date('2025-01-01') }));
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered' })]);
  });

  it('answers 409 on a second report from the card, with no second issue', async () => {
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));
    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    await expect(reportIssue(CARD_ASIN, 'user-2', 'Still skips', CARD)).rejects.toMatchObject({
      statusCode: 409,
      message: 'An issue has already been reported for this audiobook',
    });
    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered' })]);
    expect(createdBooks()).toEqual([]);
  });

  it('records on the linked book even when the library item has no ASIN', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue({ ...LIBRARY_ITEM, asin: null });
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered' })]);
  });

  it('a linked book whose only request is deleted is not preferred over one with a live request', async () => {
    books.push(book('deleted-only', { audibleAsin: LIBRARY_ASIN, absItemId: LIBRARY_GUID, createdAt: new Date('2025-01-01'), requests: [{ type: 'audiobook', deletedAt: new Date('2025-02-01') }] }));
    books.push(book('live', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, createdAt: new Date('2026-02-01'), requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'live' })]);
  });

  it('a linked book whose only request is an ebook request is not preferred over one with an audiobook request', async () => {
    books.push(book('ebook-only', { audibleAsin: LIBRARY_ASIN, plexGuid: LIBRARY_GUID, createdAt: new Date('2025-01-01'), requests: [{ type: 'ebook', deletedAt: null }] }));
    books.push(book('live', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, createdAt: new Date('2026-02-01'), requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'live' })]);
  });

  it('several linked books each with a live request: the oldest wins', async () => {
    books.push(book('newer', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, createdAt: new Date('2026-03-01'), requests: LIVE }));
    books.push(book('oldest', { audibleAsin: 'B0EARLIER1', plexGuid: LIBRARY_GUID, createdAt: new Date('2025-06-01'), requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'oldest' })]);
  });
});

describe('reportIssue: no book is linked to the library item', () => {
  it('creates a book with the item ASIN and the item details, and records on it', async () => {
    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(audibleServiceMock.getAudiobookDetails).toHaveBeenCalledWith(LIBRARY_ASIN, { fillSeries: false });
    expect(createdBooks()).toEqual([expect.objectContaining({ audibleAsin: LIBRARY_ASIN, title: 'Library Title', author: 'Library Author' })]);
    expect(prismaMock.audiobook.create).toHaveBeenCalledWith({ data: expect.objectContaining({ coverArtUrl: undefined }) });
    expect(issues).toEqual([expect.objectContaining({ audiobookId: createdBooks()[0].id })]);
  });

  it('takes the Audible details of the item ASIN when the lookup has them', async () => {
    audibleServiceMock.getAudiobookDetails.mockResolvedValue({ asin: LIBRARY_ASIN, title: 'Looked Up Title', author: 'Looked Up Author' });

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(createdBooks()).toEqual([expect.objectContaining({ audibleAsin: LIBRARY_ASIN, title: 'Looked Up Title', author: 'Looked Up Author' })]);
  });

  it('records on a saved book of the item ASIN as it is', async () => {
    books.push(book('book-lib', { audibleAsin: LIBRARY_ASIN }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(createdBooks()).toEqual([]);
    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'book-lib' })]);
  });

  it('matches the saved book ignoring case and padding of the item ASIN', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue({ ...LIBRARY_ITEM, asin: ` ${LIBRARY_ASIN.toLowerCase()} ` });
    books.push(book('book-lib', { audibleAsin: LIBRARY_ASIN }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(createdBooks()).toEqual([]);
    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'book-lib' })]);
  });

  it('several saved books of the item ASIN (any case): records on the oldest', async () => {
    books.push(book('newer', { audibleAsin: LIBRARY_ASIN, createdAt: new Date('2026-03-01') }));
    books.push(book('older', { audibleAsin: LIBRARY_ASIN.toLowerCase(), createdAt: new Date('2025-01-01') }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'older' })]);
  });

  it('stores a lowercase item ASIN trimmed as the library has it, and a second report meets the 409', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue({ ...LIBRARY_ITEM, asin: ` ${LIBRARY_ASIN.toLowerCase()} ` });

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);
    await expect(reportIssue(CARD_ASIN, 'user-2', 'Still skips', { ...CARD, plexGuid: LIBRARY_GUID })).rejects.toMatchObject({ statusCode: 409 });

    expect(createdBooks()).toEqual([expect.objectContaining({ audibleAsin: LIBRARY_ASIN.toLowerCase() })]);
    expect(issues).toHaveLength(1);
  });
});

describe('reportIssue: the linked library item cannot be used', () => {
  it('answers 404 when no library item has the sent plexGuid', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue(null);
    books.push(book('stale-link', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID }));

    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD)).rejects.toMatchObject({
      statusCode: 404,
      message: 'This audiobook is not currently in your library',
    });
    expect(createdBooks()).toEqual([]);
    expect(issues).toEqual([]);
  });

  it('answers 404 when the library item has neither a linked book nor an ASIN', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue({ ...LIBRARY_ITEM, asin: null });

    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD)).rejects.toMatchObject({ statusCode: 404 });
    expect(createdBooks()).toEqual([]);
    expect(issues).toEqual([]);
  });

  it('answers 404 without a library lookup when no plexGuid was sent', async () => {
    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', { title: 'Card Title' })).rejects.toMatchObject({ statusCode: 404 });
    expect(prismaMock.plexLibrary.findUnique).not.toHaveBeenCalled();
  });
});

describe('reportIssue: a card that matches by its own ASIN', () => {
  /** The library item holds LIBRARY_ASIN; it was delivered through a request for REQUESTED_ASIN */
  const ownCard = { title: 'Library Title', author: 'Library Author' };
  const matchOwnItem = () => findPlexMatchMock.mockImplementation(async ({ asin }: { asin: string }) => (asin === LIBRARY_ASIN ? { plexGuid: LIBRARY_GUID } : null));

  it('ignores the sent plexGuid; with no book linked to its own item, creates and records against the card ASIN, as before', async () => {
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'own-item' });
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(prismaMock.plexLibrary.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.findFirst).toHaveBeenCalledWith({ where: { audibleAsin: CARD_ASIN } });
    expect(createdBooks()).toEqual([expect.objectContaining({ audibleAsin: CARD_ASIN, title: 'Card Title', author: 'Card Author' })]);
    expect(issues).toEqual([expect.objectContaining({ audiobookId: createdBooks()[0].id })]);
  });

  it('with no linked book, records on the saved book of the card ASIN', async () => {
    matchOwnItem();
    books.push(book('own-row', { audibleAsin: LIBRARY_ASIN }));

    await reportIssue(LIBRARY_ASIN, 'user-1', 'Audio skips', ownCard);

    expect(createdBooks()).toEqual([]);
    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'own-row' })]);
  });

  it('records on the book linked to its item (another ASIN) and creates no book', async () => {
    matchOwnItem();
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(LIBRARY_ASIN, 'user-1', 'Audio skips', ownCard);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered' })]);
    expect(createdBooks()).toEqual([]);
    expect(prismaMock.plexLibrary.findUnique).not.toHaveBeenCalled();
  });

  it('prefers the linked book over a saved book of the card ASIN', async () => {
    matchOwnItem();
    books.push(book('own-row', { audibleAsin: LIBRARY_ASIN, createdAt: new Date('2025-01-01') }));
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, plexGuid: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(LIBRARY_ASIN, 'user-1', 'Audio skips', ownCard);

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered' })]);
  });

  it('a second report meets the 409 whichever card it comes from', async () => {
    matchOwnItem();
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(LIBRARY_ASIN, 'user-1', 'Audio skips', ownCard);
    await expect(reportIssue(LIBRARY_ASIN, 'user-2', 'Still skips', ownCard)).rejects.toMatchObject({ statusCode: 409 });
    await expect(reportIssue(CARD_ASIN, 'user-3', 'Still skips', CARD)).rejects.toMatchObject({ statusCode: 409 });

    expect(issues).toEqual([expect.objectContaining({ audiobookId: 'delivered' })]);
    expect(createdBooks()).toEqual([]);
  });

  it('a report from the edition card first, then from the item own card: 409', async () => {
    matchOwnItem();
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);
    await expect(reportIssue(LIBRARY_ASIN, 'user-2', 'Still skips', ownCard)).rejects.toMatchObject({ statusCode: 409 });

    expect(issues).toHaveLength(1);
    expect(createdBooks()).toEqual([]);
  });
});

describe('reportIssue: log lines', () => {
  const infoText = () => loggerMock.info.mock.calls.map((c) => String(c[0])).join('\n');

  it('the linked-book line names the library item and the book, not the card ASIN', async () => {
    books.push(book('delivered', { audibleAsin: REQUESTED_ASIN, absItemId: LIBRARY_GUID, requests: LIVE }));

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(infoText()).toContain(LIBRARY_GUID);
    expect(infoText()).toContain('delivered');
    expect(infoText()).not.toContain(CARD_ASIN);
  });

  it('the item-ASIN line names the library item and its ASIN, not the card ASIN', async () => {
    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(infoText()).toContain(LIBRARY_GUID);
    expect(infoText()).toContain(LIBRARY_ASIN);
    expect(infoText()).not.toContain(CARD_ASIN);
  });
});

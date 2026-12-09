/**
 * Component: Reported Issue Report Tests (card owned through another edition, #639)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * A card owned through another edition links that library item by `plexGuid`. When the card's own
 * ASIN is not in the library, the issue is recorded against the linked library item's ASIN, with
 * that item's details (never the card's). An unknown item, or one without an ASIN, gets the usual 404.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = { ...createPrismaMock(), reportedIssue: { findFirst: vi.fn(), create: vi.fn() } };
const audibleServiceMock = vi.hoisted(() => ({ getAudiobookDetails: vi.fn() }));
const jobQueueMock = vi.hoisted(() => ({ addNotificationJob: vi.fn() }));
const findPlexMatchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({
  RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: findPlexMatchMock }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => audibleServiceMock }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));

const { reportIssue } = await import('@/lib/services/reported-issue.service');

const CARD_ASIN = 'B0CARDED01';
const LIBRARY_ASIN = 'B0LIBRARY1';
const LIBRARY_GUID = 'library-item-1';
const CARD = { title: 'Card Title', author: 'Card Author', coverArtUrl: 'https://m.media-amazon.com/images/I/card._SL500_.jpg', plexGuid: LIBRARY_GUID };
const LIBRARY_ITEM = { plexGuid: LIBRARY_GUID, asin: LIBRARY_ASIN, title: 'Library Title', author: 'Library Author' };

beforeEach(() => {
  vi.clearAllMocks();
  findPlexMatchMock.mockResolvedValue(null);
  prismaMock.plexLibrary.findUnique.mockResolvedValue(LIBRARY_ITEM);
  audibleServiceMock.getAudiobookDetails.mockResolvedValue(null);
  prismaMock.audiobook.findFirst.mockResolvedValue(null);
  prismaMock.audiobook.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'book-1', ...data }));
  prismaMock.reportedIssue.findFirst.mockResolvedValue(null);
  prismaMock.reportedIssue.create.mockResolvedValue({ id: 'issue-1', reporter: { plexUsername: 'u' } });
  jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
});

describe('reportIssue: a card owned through another edition', () => {
  it('records the issue against the linked library item ASIN, with that item details', async () => {
    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(prismaMock.plexLibrary.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { plexGuid: LIBRARY_GUID } }));
    expect(audibleServiceMock.getAudiobookDetails).toHaveBeenCalledWith(LIBRARY_ASIN, { fillSeries: false });
    expect(prismaMock.audiobook.findFirst).toHaveBeenCalledWith({ where: { audibleAsin: LIBRARY_ASIN } });
    expect(prismaMock.audiobook.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ audibleAsin: LIBRARY_ASIN, title: 'Library Title', author: 'Library Author', coverArtUrl: undefined }),
    });
    expect(prismaMock.reportedIssue.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ audiobookId: 'book-1' }) }));
  });

  it('takes the Audible details of the library item ASIN when the lookup has them', async () => {
    audibleServiceMock.getAudiobookDetails.mockResolvedValue({ asin: LIBRARY_ASIN, title: 'Looked Up Title', author: 'Looked Up Author' });

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(prismaMock.audiobook.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ audibleAsin: LIBRARY_ASIN, title: 'Looked Up Title', author: 'Looked Up Author' }),
    });
  });

  it('links a saved book of the library item ASIN as it is', async () => {
    prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'book-lib', audibleAsin: LIBRARY_ASIN, title: 'Library Title', author: 'Library Author' });

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(prismaMock.audiobook.create).not.toHaveBeenCalled();
    expect(prismaMock.reportedIssue.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ audiobookId: 'book-lib' }) }));
  });

  it('answers 409 when the library item edition already has an open issue', async () => {
    prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'book-lib', audibleAsin: LIBRARY_ASIN, title: 'Library Title', author: 'Library Author' });
    prismaMock.reportedIssue.findFirst.mockResolvedValue({ id: 'issue-0', status: 'open' });

    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD)).rejects.toMatchObject({
      statusCode: 409,
      message: 'An issue has already been reported for this audiobook',
    });
    expect(prismaMock.reportedIssue.findFirst).toHaveBeenCalledWith({ where: { audiobookId: 'book-lib', status: 'open' } });
    expect(prismaMock.reportedIssue.create).not.toHaveBeenCalled();
  });
});

describe('reportIssue: the linked library item cannot be used', () => {
  it('answers 404 when no library item has the sent plexGuid', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue(null);

    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD)).rejects.toMatchObject({
      statusCode: 404,
      message: 'This audiobook is not currently in your library',
    });
    expect(prismaMock.audiobook.create).not.toHaveBeenCalled();
    expect(prismaMock.reportedIssue.create).not.toHaveBeenCalled();
  });

  it('answers 404 when the library item has no ASIN', async () => {
    prismaMock.plexLibrary.findUnique.mockResolvedValue({ ...LIBRARY_ITEM, asin: null });

    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD)).rejects.toMatchObject({ statusCode: 404 });
    expect(prismaMock.audiobook.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.reportedIssue.create).not.toHaveBeenCalled();
  });

  it('answers 404 without a library lookup when no plexGuid was sent', async () => {
    await expect(reportIssue(CARD_ASIN, 'user-1', 'Audio skips', { title: 'Card Title' })).rejects.toMatchObject({ statusCode: 404 });
    expect(prismaMock.plexLibrary.findUnique).not.toHaveBeenCalled();
  });
});

describe('reportIssue: a card that matches by its own ASIN', () => {
  it('ignores the sent plexGuid and records against the card ASIN', async () => {
    findPlexMatchMock.mockResolvedValue({ plexGuid: 'own-item' });

    await reportIssue(CARD_ASIN, 'user-1', 'Audio skips', CARD);

    expect(prismaMock.plexLibrary.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.findFirst).toHaveBeenCalledWith({ where: { audibleAsin: CARD_ASIN } });
    expect(prismaMock.audiobook.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ audibleAsin: CARD_ASIN, title: 'Card Title', author: 'Card Author' }),
    });
  });
});

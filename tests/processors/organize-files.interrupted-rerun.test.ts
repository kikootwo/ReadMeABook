/**
 * Component: Organize Files Processor Tests (an interrupted import run again, #679)
 * Documentation: documentation/backend/services/jobs.md
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const organizerMock = vi.hoisted(() => ({ organize: vi.fn() }));
const jobQueueMock = vi.hoisted(() => ({ addNotificationJob: vi.fn(() => Promise.resolve()) }));
const configMock = vi.hoisted(() => ({ getBackendMode: vi.fn(), get: vi.fn() }));
const audibleServiceMock = vi.hoisted(() => ({ getAudiobookDetails: vi.fn() }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/file-organizer', () => ({ getFileOrganizer: () => organizerMock }));
vi.mock('@/lib/services/library', () => ({ getLibraryService: () => ({ triggerLibraryScan: vi.fn() }) }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => configMock }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => audibleServiceMock }));
// The first post-import step: the order test checks the mark is cleared before it runs
const postImportMock = vi.hoisted(() => ({ applyPostImportCategory: vi.fn(async () => undefined) }));
vi.mock('@/lib/processors/post-import-category', () => postImportMock);

type StatusFilter = { not?: string; notIn?: string[]; in?: string[] };

/**
 * The request row as the database holds it: the conditional `processing` claim matches it only
 * when its filter would (a claim that matches moves it to processing), every other write lands
 */
function requestRow(row: { status: string; deletedAt: Date | null }) {
  prismaMock.request.updateMany.mockImplementation((async ({ where, data }: { where: { deletedAt?: null; status?: StatusFilter }; data: { status?: string } }) => {
    if (data.status !== 'processing') return { count: 1 };
    const s = where.status ?? {};
    const matches = !row.deletedAt && row.status !== 'cancelled'
      && (s.not === undefined || row.status !== s.not)
      && (s.notIn === undefined || !s.notIn.includes(row.status))
      && (s.in === undefined || s.in.includes(row.status));
    if (matches) row.status = 'processing';
    return { count: matches ? 1 : 0 };
  }) as never);
  prismaMock.request.findUnique.mockImplementation((async ({ select }: { select?: Record<string, boolean> }) =>
    select?.status ? { status: row.status, deletedAt: row.deletedAt } : { id: 'req-i', type: 'audiobook', userId: 'u1', user: { plexUsername: 'testuser' } }
  ) as never);
  return row;
}

const job = { requestId: 'req-i', audiobookId: 'a1', downloadPath: '/downloads/book', jobId: 'job-i' };
const ALREADY_IMPORTED = { success: true, message: 'Request already imported, not imported again', requestId: 'req-i' };
const STOPPED = { success: true, message: 'Request cancelled or deleted, not imported', requestId: 'req-i' };

describe('processOrganizeFiles: an import run again after it was interrupted (#679)', () => {
  beforeAll(async () => {
    await import('@/lib/processors/organize-files.processor');
  }, 60000);

  beforeEach(() => {
    vi.clearAllMocks();
    audibleServiceMock.getAudiobookDetails.mockResolvedValue(null);
    configMock.getBackendMode.mockResolvedValue('plex');
    configMock.get.mockResolvedValue(null);
    prismaMock.request.update.mockResolvedValue({});
    prismaMock.audiobook.update.mockResolvedValue({});
    prismaMock.audiobook.findUnique.mockResolvedValue({ id: 'a1', title: 'Book', author: 'Author', narrator: null, coverArtUrl: null, audibleAsin: null });
    organizerMock.organize.mockResolvedValue({
      success: true,
      targetPath: '/media/Author/Book',
      filesMovedCount: 1,
      errors: [],
      audioFiles: ['/media/Author/Book/Book.m4b'],
    });
  });

  it.each(['available', 'downloaded'])('a run of a job that already claimed its request imports, though the request is now %s', async (status) => {
    requestRow({ status, deletedAt: null });
    const markClaimed = vi.fn().mockResolvedValue(undefined);

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    // .catch: on main the claim is refused, so the result below is the proof either way
    const result = await processOrganizeFiles(job, { claimedBefore: true, markClaimed }).catch((error: unknown) => error);

    expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'req-i', deletedAt: null, status: { not: 'cancelled' } },
      data: expect.objectContaining({ status: 'processing' }),
    }));
    expect(organizerMock.organize).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, message: 'Files organized successfully', targetPath: '/media/Author/Book' });
    expect(prismaMock.request.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'downloaded' }) }));
    // The job already carries its mark: nothing is written again
    expect(markClaimed).not.toHaveBeenCalled();
  });

  it.each(['available', 'downloaded'])('a job that never claimed its request still ends "already imported" on a %s request, and records no claim', async (status) => {
    requestRow({ status, deletedAt: null });
    const markClaimed = vi.fn().mockResolvedValue(undefined);

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    const result = await processOrganizeFiles(job, { claimedBefore: false, markClaimed });

    expect(result).toEqual(ALREADY_IMPORTED);
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'req-i', deletedAt: null, status: { notIn: ['cancelled', 'available', 'downloaded'] } },
    }));
    expect(organizerMock.organize).not.toHaveBeenCalled();
    expect(markClaimed).not.toHaveBeenCalled();
  });

  it('a payload run with no run details (a direct call) keeps the completed-status test', async () => {
    requestRow({ status: 'available', deletedAt: null });

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    await expect(processOrganizeFiles(job)).resolves.toEqual(ALREADY_IMPORTED);
    expect(organizerMock.organize).not.toHaveBeenCalled();
  });

  describe.each([
    ['cancelled', { status: 'cancelled', deletedAt: null }],
    ['deleted', { status: 'available', deletedAt: new Date('2026-12-01T00:00:00Z') }],
  ])('a %s request is never imported', (_label, row) => {
    it.each([true, false])('claimedBefore %s', async (claimedBefore) => {
      requestRow({ ...row });
      const markClaimed = vi.fn().mockResolvedValue(undefined);

      const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
      const result = await processOrganizeFiles(job, { claimedBefore, markClaimed });

      expect(result).toEqual(STOPPED);
      expect(prismaMock.audiobook.findUnique).not.toHaveBeenCalled();
      expect(organizerMock.organize).not.toHaveBeenCalled();
      expect(prismaMock.request.update).not.toHaveBeenCalled();
      expect(markClaimed).not.toHaveBeenCalled();
    });
  });

  it('a first run records its claim in the job once, after the claim and before any file is touched', async () => {
    const row = requestRow({ status: 'awaiting_import', deletedAt: null });
    const markClaimed = vi.fn(async () => {
      expect(row.status).toBe('processing');
      expect(organizerMock.organize).not.toHaveBeenCalled();
    });

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    const result = await processOrganizeFiles(job, { claimedBefore: false, markClaimed });

    expect(result).toMatchObject({ success: true, message: 'Files organized successfully' });
    expect(markClaimed).toHaveBeenCalledTimes(1);
    expect(organizerMock.organize).toHaveBeenCalledTimes(1);
  });

  it('a claim that cannot be recorded logs a warning and the import goes on', async () => {
    const { RMABLogger } = await import('@/lib/utils/logger');
    const warn = vi.spyOn(RMABLogger.prototype, 'warn');
    requestRow({ status: 'awaiting_import', deletedAt: null });
    const markClaimed = vi.fn().mockRejectedValue(new Error('Connection is closed.'));

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    const result = await processOrganizeFiles(job, { claimedBefore: false, markClaimed });

    expect(result).toMatchObject({ success: true, message: 'Files organized successfully' });
    expect(warn).toHaveBeenCalledWith(
      'Could not record in job job-i that it claimed request req-i (Connection is closed.); if this run is cut short, its rerun will not import a request that has since become downloaded or available'
    );
    warn.mockRestore();
  });

  it.each([false, true])('a run (claimedBefore %s) clears the mark right after the request is set downloaded, before the first post-import step', async (claimedBefore) => {
    requestRow({ status: claimedBefore ? 'available' : 'awaiting_import', deletedAt: null });
    const seen: { downloadedWritten?: boolean; postImportStarted?: boolean } = {};
    const markDelivered = vi.fn(async () => {
      seen.downloadedWritten = prismaMock.request.update.mock.calls.some(([arg]: [{ data: { status?: string } }]) => arg.data.status === 'downloaded');
      seen.postImportStarted = postImportMock.applyPostImportCategory.mock.calls.length > 0;
    });

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    const result = await processOrganizeFiles(job, { claimedBefore, markClaimed: vi.fn().mockResolvedValue(undefined), markDelivered });

    expect(result).toMatchObject({ success: true, message: 'Files organized successfully' });
    expect(markDelivered).toHaveBeenCalledTimes(1);
    expect(seen).toEqual({ downloadedWritten: true, postImportStarted: false });
    expect(postImportMock.applyPostImportCategory).toHaveBeenCalledWith('req-i', expect.anything());
  });

  it('a failed import never clears the mark (its rerun imports)', async () => {
    requestRow({ status: 'awaiting_import', deletedAt: null });
    organizerMock.organize.mockResolvedValue({ success: false, errors: ['disk full'], audioFiles: [] });
    const markDelivered = vi.fn().mockResolvedValue(undefined);

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    await processOrganizeFiles(job, { claimedBefore: false, markClaimed: vi.fn().mockResolvedValue(undefined), markDelivered }).catch(() => undefined);

    expect(markDelivered).not.toHaveBeenCalled();
  });

  it('a mark that cannot be cleared after delivery logs a warning and the import still succeeds', async () => {
    const { RMABLogger } = await import('@/lib/utils/logger');
    const warn = vi.spyOn(RMABLogger.prototype, 'warn');
    requestRow({ status: 'awaiting_import', deletedAt: null });
    const markDelivered = vi.fn().mockRejectedValue(new Error('Connection is closed.'));

    const { processOrganizeFiles } = await import('@/lib/processors/organize-files.processor');
    const result = await processOrganizeFiles(job, { claimedBefore: false, markClaimed: vi.fn().mockResolvedValue(undefined), markDelivered });

    expect(result).toMatchObject({ success: true, message: 'Files organized successfully' });
    expect(warn).toHaveBeenCalledWith('Could not record in job job-i that request req-i is delivered (Connection is closed.); a rerun of this job would import it again');
    warn.mockRestore();
  });
});

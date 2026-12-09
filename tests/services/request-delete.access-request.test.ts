/**
 * Component: Request delete guard for access requests (#624)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * Deleting an access request removes its row only, whatever its history: no file, Audiobookshelf,
 * download-client or library-record call, no book reset. When a delete removes the library copy, the
 * book's granted access requests move on in the same transaction (as the scan's removal sweep). Linked ebook requests keep today's rule
 * (undelivered soft-deleted, delivered unlinked); parentless ebook requests on the book are untouched.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const forbidden = vi.hoisted(() => {
  const fail = (name: string) => vi.fn(async () => { throw new Error(`${name} must not run for an access request`); });
  return {
    removeAudiobookFolder: fail('removeAudiobookFolder'),
    deleteBackendItem: fail('deleteBackendItem'),
    deleteLibraryRecords: fail('deleteLibraryRecords'),
    removeEbookFiles: fail('removeEbookFiles'),
    cleanUpRequestDownload: fail('cleanUpRequestDownload'),
    fsCall: fail('fs'),
    absCall: fail('Audiobookshelf'),
  };
});
const refreshMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => ({ RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('@/lib/services/request-delete-files', () => ({
  removeAudiobookFolder: forbidden.removeAudiobookFolder,
  deleteBackendItem: forbidden.deleteBackendItem,
  deleteLibraryRecords: forbidden.deleteLibraryRecords,
  removeEbookFiles: forbidden.removeEbookFiles,
  describeKept: () => '',
}));
vi.mock('@/lib/services/request-delete-download', () => ({
  cleanUpRequestDownload: forbidden.cleanUpRequestDownload,
  emptyDownloadCleanupCounts: () => ({ torrentsRemoved: 0, torrentsKeptSeeding: 0, torrentsKeptUnlimited: 0, torrentsKeptShared: 0, torrentsKeptNotOwned: 0 }),
}));
// Any export read from these modules is a call that fails the test (`then` excluded: the module is not a promise)
const trap = (fn: unknown) => new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : key === 'default' ? trap(fn) : fn) });
vi.mock('fs/promises', () => trap(forbidden.fsCall));
vi.mock('@/lib/services/audiobookshelf/api', () => trap(forbidden.absCall));
vi.mock('@/lib/services/discord/discord-runtime', () => ({ refreshDiscordRequestCards: refreshMock }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => ({ getBackendMode: async () => 'audiobookshelf' }) }));

const BOOK = { id: 'ab-1', title: 'Held', author: 'A', narrator: null, audibleAsin: 'B0HELD', plexGuid: null, absItemId: 'abs-1', filePath: '/media/A/Held', fileFormat: 'm4b', filesHash: 'h' };
const accessRow = (over: Record<string, unknown> = {}) => ({
  id: 'req-access', userId: 'carol', audiobookId: 'ab-1', type: 'audiobook', status: 'available', accessRequest: true,
  completedAt: new Date(), placedEbookFiles: null, audiobook: BOOK, downloadHistory: [], ...over,
});

async function remove(options = {}) {
  const { deleteRequest } = await import('@/lib/services/request-delete.service');
  return deleteRequest('req-access', 'admin-1', options);
}

describe('deleting an access request (#624)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.request.findFirst.mockResolvedValue(accessRow());
    prismaMock.request.findMany.mockResolvedValue([]);
    prismaMock.request.update.mockResolvedValue({});
    prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.request.count.mockResolvedValue(0);
  });

  it.each(['available', 'awaiting_approval', 'denied', 'cancelled'])('%s: only the row is soft-deleted; no file, ABS, download or library call', async (status) => {
    prismaMock.request.findFirst.mockResolvedValue(accessRow({ status }));
    const result = await remove();

    expect(result).toEqual({
      success: true,
      message: 'Request deleted; files kept: it is an access request: the book stays in the library',
      filesDeleted: false,
      filesKeptReason: 'it is an access request: the book stays in the library',
      torrentsRemoved: 0, torrentsKeptSeeding: 0, torrentsKeptUnlimited: 0, torrentsKeptShared: 0, torrentsKeptNotOwned: 0,
    });
    for (const fn of Object.values(forbidden)) expect(fn).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.update).not.toHaveBeenCalled();
    expect(prismaMock.plexLibrary.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.request.update).not.toHaveBeenCalled();
    // A compare-and-set on the flag: the row is soft-deleted only while it is still an access request
    expect(prismaMock.request.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith({ where: { id: 'req-access', accessRequest: true, deletedAt: null }, data: { deletedAt: expect.any(Date), deletedBy: 'admin-1' } });
    expect(refreshMock).toHaveBeenCalledWith('req-access');
  });

  it('reads the flag on its own load', async () => {
    await remove();
    expect(prismaMock.request.findFirst).toHaveBeenCalledWith(expect.objectContaining({ omit: { accessRequest: false } }));
  });

  it('linked ebook requests: undelivered soft-deleted, delivered unlinked; parentless ones never queried', async () => {
    prismaMock.request.findMany.mockResolvedValue([
      { id: 'eb-waiting', status: 'searching', completedAt: null, placedEbookFiles: null },
      { id: 'eb-done', status: 'downloaded', completedAt: new Date(), placedEbookFiles: null },
    ]);
    await remove();

    expect(prismaMock.request.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { deletedAt: null, parentRequestId: 'req-access' } }));
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['eb-waiting'] } }, data: { deletedAt: expect.any(Date), deletedBy: 'admin-1' } });
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['eb-done'] } }, data: { parentRequestId: null } });
    expect(refreshMock).toHaveBeenCalledWith('eb-waiting');
    for (const fn of Object.values(forbidden)) expect(fn).not.toHaveBeenCalled();
  });

  it('bulk delete still refuses it (InLibrary), nothing written', async () => {
    const result = await remove({ refuseInLibrary: true });
    expect(result).toMatchObject({ success: false, error: 'InLibrary' });
    expect(prismaMock.request.update).not.toHaveBeenCalled();
    expect(prismaMock.request.updateMany).not.toHaveBeenCalled();
  });

  it('an access request with download records is still deleted row-only: the library copy and its files stay', async () => {
    prismaMock.request.findFirst.mockResolvedValue(accessRow({
      downloadHistory: [{ id: 'dh-1', indexerName: 'Idx', torrentHash: 'abc', downloadClient: 'qbittorrent', downloadClientId: 'abc' }],
    }));
    const result = await remove();
    expect(result).toMatchObject({ success: true, filesDeleted: false, filesKeptReason: 'it is an access request: the book stays in the library' });
    for (const fn of Object.values(forbidden)) expect(fn).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.update).not.toHaveBeenCalled();
    expect(prismaMock.plexLibrary.deleteMany).not.toHaveBeenCalled();
  });

  it("a normal request on the same book takes today's path", async () => {
    prismaMock.request.findFirst.mockResolvedValue(accessRow({ accessRequest: false }));
    await remove();
    expect(forbidden.removeAudiobookFolder).toHaveBeenCalled();
  });

  describe('an approval clears the flag between the load and the row-only delete', () => {
    const download = { id: 'dh-1', indexerName: 'Idx', torrentHash: 'abc', downloadClient: 'qbittorrent', downloadClientId: 'abc' };
    const rowOnlyClaim = { where: { id: 'req-access', accessRequest: true, deletedAt: null }, data: { deletedAt: expect.any(Date), deletedBy: 'admin-1' } };

    beforeEach(() => {
      prismaMock.request.updateMany.mockResolvedValue({ count: 0 }); // the row is not an access request any more
    });

    it('the row-only delete claims nothing, and the ordinary full delete runs on a fresh load, download clean-up included', async () => {
      prismaMock.request.findFirst
        .mockResolvedValueOnce(accessRow({ status: 'awaiting_approval' }))
        .mockResolvedValueOnce(accessRow({ status: 'downloading', accessRequest: false, completedAt: null, downloadHistory: [download] }));
      forbidden.cleanUpRequestDownload.mockResolvedValueOnce({ torrentsRemoved: 1, torrentsKeptSeeding: 0, torrentsKeptUnlimited: 0, torrentsKeptShared: 0, torrentsKeptNotOwned: 0 });
      forbidden.removeAudiobookFolder.mockResolvedValueOnce({ kind: 'kept', reason: 'the folder holds another import' });

      const result = await remove();

      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(rowOnlyClaim);
      expect(prismaMock.request.findFirst).toHaveBeenCalledTimes(2);
      expect(forbidden.cleanUpRequestDownload).toHaveBeenCalledWith('req-access', download);
      expect(result).toMatchObject({ success: true, torrentsRemoved: 1, filesKeptReason: 'the folder holds another import' });
      expect(prismaMock.request.update).toHaveBeenCalledWith({ where: { id: 'req-access' }, data: { deletedAt: expect.any(Date), deletedBy: 'admin-1' } });
    });

    it('flagged again on the fresh load and still not claimed: the delete fails with nothing deleted', async () => {
      const result = await remove();

      expect(result).toMatchObject({ success: false, message: 'Failed to delete request' });
      expect(prismaMock.request.findFirst).toHaveBeenCalledTimes(2);
      expect(prismaMock.request.updateMany).toHaveBeenCalledTimes(2);
      expect(prismaMock.request.update).not.toHaveBeenCalled();
      for (const fn of Object.values(forbidden)) expect(fn).not.toHaveBeenCalled();
    });
  });

  describe('a delete that removes the library copy', () => {
    const ownerRow = () => accessRow({ id: 'req-owner', userId: 'alice', accessRequest: false });
    const accessMove = () => prismaMock.request.updateMany.mock.calls.map(([args]) => args).find((args) => args.where.accessRequest === true);

    beforeEach(() => {
      prismaMock.request.findFirst.mockResolvedValue(ownerRow());
      prismaMock.audiobook.update.mockResolvedValue({});
      forbidden.deleteBackendItem.mockResolvedValueOnce(undefined);
      forbidden.deleteLibraryRecords.mockResolvedValueOnce(undefined);
    });

    it("moves the book's granted access requests on in the same transaction: failed, flag cleared", async () => {
      forbidden.removeAudiobookFolder.mockResolvedValueOnce({ kind: 'removed', folder: '/media/A/Held', mediaDir: '/media' });
      const { deleteRequest } = await import('@/lib/services/request-delete.service');
      expect(await deleteRequest('req-owner', 'admin-1')).toMatchObject({ success: true });

      expect(accessMove()).toEqual({
        where: { audiobookId: 'ab-1', type: 'audiobook', status: 'available', accessRequest: true, deletedAt: null },
        data: { status: 'failed', errorMessage: 'Removed from library. Request it again to download it.', accessRequest: false, updatedAt: expect.any(Date) },
      });
      expect(prismaMock.$transaction).toHaveBeenCalledWith([expect.anything(), expect.anything()]);
      expect(prismaMock.audiobook.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ absItemId: null }) }));
    });

    it('audio kept in the folder: the access requests go back to downloaded, as the sweep does', async () => {
      forbidden.removeAudiobookFolder.mockResolvedValueOnce({ kind: 'removed', folder: '/media/A/Held', mediaDir: '/media', kept: [{ name: 'other.m4b', why: 'another request' }] });
      const { deleteRequest } = await import('@/lib/services/request-delete.service');
      await deleteRequest('req-owner', 'admin-1');
      expect(accessMove()?.data).toEqual({ status: 'downloaded', accessRequest: false, updatedAt: expect.any(Date) });
    });

    it('bulk delete leaves the library index, so the access requests stay', async () => {
      forbidden.removeAudiobookFolder.mockResolvedValueOnce({ kind: 'none' });
      // a book row with no folder or item id: bulk delete lets it through
      prismaMock.request.findFirst.mockResolvedValue(accessRow({ id: 'req-owner', accessRequest: false, audiobook: { ...BOOK, filePath: null, absItemId: null } }));
      const { deleteRequest } = await import('@/lib/services/request-delete.service');
      await deleteRequest('req-owner', 'admin-1', { refuseInLibrary: true });
      expect(accessMove()).toBeUndefined();
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.audiobook.update).toHaveBeenCalled();
    });
  });
});

/**
 * Component: Every access-request guard sees the flag (#624)
 * Documentation: documentation/admin-features/request-approval.md
 *
 * The database client omits `requests.access_request` from every read unless the read opts in
 * (src/lib/db.ts). Here the fake client does the same, so a guard that reads a row without the flag
 * fails this test. Covered: approval (grant, never a search), delete (row only), every route that
 * starts a search, a download or an import for a request (409 AccessRequest, nothing written or
 * queued), and the scan's removal sweep (clears the flag in its own write).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const jobQueueMock = vi.hoisted(() => ({
  addSearchJob: vi.fn(), addSearchEbookJob: vi.fn(), addDownloadJob: vi.fn(), addStartDirectDownloadJob: vi.fn(),
  addNotificationJob: vi.fn(async () => undefined), addOrganizeJob: vi.fn(),
}));
const authUser = vi.hoisted(() => ({ id: 'admin-1', sub: 'admin-1', role: 'admin', username: 'boss' }));
const forbidden = vi.hoisted(() => {
  const fail = (name: string) => vi.fn(async () => { throw new Error(`${name} must not run for an access request`); });
  return { removeAudiobookFolder: fail('removeAudiobookFolder'), deleteBackendItem: fail('deleteBackendItem'), deleteLibraryRecords: fail('deleteLibraryRecords'), removeEbookFiles: fail('removeEbookFiles'), cleanUpRequestDownload: fail('cleanUpRequestDownload') };
});
const applyItemMarksMock = vi.hoisted(() => vi.fn(async () => ({ tagged: 1, alreadyTagged: 0, failed: 0 })));
const ROOT = vi.hoisted(() => ({ dir: '' }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/utils/logger', () => {
  const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  return { RMABLogger: { create: logger, forJob: logger } };
});
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: object, handler: (r: unknown) => unknown) => handler(Object.assign(req, { user: authUser })),
  requireAdmin: (_req: unknown, handler: () => unknown) => handler(),
}));
vi.mock('@/lib/middleware/interactive-search-access', () => ({ denyWithoutInteractiveSearchAccess: async () => null }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({
    get: async (key: string) => (key === 'system.backend_mode' ? 'audiobookshelf' : key === 'ebook_annas_archive_enabled' ? 'true' : null),
    getBackendMode: async () => 'audiobookshelf',
    getAudibleRegion: async () => 'us',
  }),
}));
vi.mock('@/lib/services/ebook-sources', () => ({ ebookSourcesEnabled: async () => true }));
vi.mock('@/lib/services/request-delete-files', () => ({ ...forbidden, describeKept: () => '' }));
vi.mock('@/lib/services/request-delete-download', () => ({
  cleanUpRequestDownload: forbidden.cleanUpRequestDownload,
  emptyDownloadCleanupCounts: () => ({ torrentsRemoved: 0, torrentsKeptSeeding: 0, torrentsKeptUnlimited: 0, torrentsKeptShared: 0, torrentsKeptNotOwned: 0 }),
}));
vi.mock('@/lib/services/discord/discord-runtime', () => ({ syncDiscordApprovalDecision: vi.fn(), refreshDiscordRequestCards: vi.fn() }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: async () => ({ plexGuid: 'abs-item-1', asin: 'B0HELD0001' }) }));
vi.mock('@/lib/services/audiobookshelf/requester-tags', () => ({ isRequesterTaggingOn: async () => true, applyItemMarks: applyItemMarksMock }));
vi.mock('@/lib/services/audiobookshelf/requester-tag-users', () => ({ loadRequesterTagMap: async () => ({ tagByUser: new Map([['user-1', 'req:carol']]) }) }));

const BOOK = { id: 'ab-1', title: 'Held', author: 'A', narrator: null, audibleAsin: 'B0HELD0001', plexGuid: null, absItemId: 'abs-item-1', filePath: '/media/A/Held', filesHash: 'h' };
let row: Record<string, unknown>;

type Args = { where?: Record<string, unknown>; omit?: { accessRequest?: boolean }; select?: Record<string, unknown> };

/** Plain field equality on the fixture row; `accessRequest` reads as the database stores it. */
function matches(where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'audiobook' || key === 'NOT' || key === 'OR') return false; // book-wide counts: no other row
    const have = row[key];
    if (want === null) return have == null;
    if (typeof want === 'object' && want !== null && 'in' in want) return (want as { in: unknown[] }).in.includes(have);
    return have === want;
  });
}

/** A read as the real client returns it: the flag only when the read opts in. */
function read(args: Args) {
  if (!matches(args.where)) return null;
  const full: Record<string, unknown> = { ...row, audiobook: { ...BOOK }, user: { id: row.userId, plexUsername: 'carol' }, downloadHistory: [] };
  if (args.select && !args.select.accessRequest) delete full.accessRequest;
  else if (!args.select && args.omit?.accessRequest !== false) delete full.accessRequest;
  return full;
}

function nothingStarted() {
  for (const job of ['addSearchJob', 'addSearchEbookJob', 'addDownloadJob', 'addStartDirectDownloadJob', 'addOrganizeJob'] as const) {
    expect(jobQueueMock[job]).not.toHaveBeenCalled();
  }
  expect(prismaMock.request.update).not.toHaveBeenCalled();
  expect(prismaMock.request.create).not.toHaveBeenCalled();
}

const post = (url: string, body: unknown, method = 'POST') =>
  new NextRequest(`http://localhost${url}`, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const params = { params: Promise.resolve({ id: 'req-access' }) };
const MAGNET = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';

/** Every route that can start a search, a download or an import for an existing request. */
const ROUTES: Array<[string, () => Promise<Response>]> = [
  ['select-torrent', async () => (await import('@/app/api/requests/[id]/select-torrent/route')).POST(post('/x', { torrent: { title: 'T', size: 1, downloadUrl: MAGNET } }), params)],
  ['interactive-search', async () => (await import('@/app/api/requests/[id]/interactive-search/route')).POST(post('/x', {}), params)],
  ['manual-search ("Search again")', async () => (await import('@/app/api/requests/[id]/manual-search/route')).POST(post('/x', {}), params)],
  ['PATCH retry', async () => (await import('@/app/api/requests/[id]/route')).PATCH(post('/x', { action: 'retry' }, 'PATCH'), params)],
  ['admin add-torrent', async () => (await import('@/app/api/admin/requests/[id]/add-torrent/route')).POST(post('/x', { magnet: MAGNET }), params)],
  ['admin retry-download', async () => (await import('@/app/api/admin/requests/[id]/retry-download/route')).POST(post('/x', {}), params)],
  ['admin search terms with a new search', async () => (await import('@/app/api/admin/requests/[id]/search-terms/route')).PATCH(post('/x', { customSearchTerms: 'held', triggerSearch: true }, 'PATCH'), params)],
  ['select-ebook', async () => (await import('@/app/api/requests/[id]/select-ebook/route')).POST(post('/x', { ebook: { source: 'annas_archive', downloadUrls: ['https://example.invalid/x'] } }), params)],
  ['interactive-search-ebook', async () => (await import('@/app/api/requests/[id]/interactive-search-ebook/route')).POST(post('/x', {}), params)],
  ['fetch-ebook', async () => (await import('@/app/api/requests/[id]/fetch-ebook/route')).POST(post('/x', {}), params)],
  ['admin manual import into the request', async () => (await import('@/app/api/admin/manual-import/route')).POST(post('/x', { folderPath: ROOT.dir, requestId: 'req-access', audiobookId: 'ab-1' }))],
];

describe('every access-request guard sees the flag, though reads omit it by default (#624)', () => {
  ROOT.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-624-'));
  fs.writeFileSync(path.join(ROOT.dir, 'Held.m4b'), 'audio');
  afterAll(() => fs.rmSync(ROOT.dir, { recursive: true, force: true }));

  beforeEach(() => {
    vi.clearAllMocks();
    row = { id: 'req-access', userId: 'user-1', audiobookId: 'ab-1', type: 'audiobook', status: 'failed', accessRequest: true, deletedAt: null, selectedTorrent: null, approvalBypassedBy: null, releaseDate: null, completedAt: null, placedEbookFiles: null, customSearchTerms: null };
    prismaMock.request.findFirst.mockImplementation(async (args: Args) => read(args));
    prismaMock.request.findUnique.mockImplementation(async (args: Args) => read(args));
    prismaMock.request.findMany.mockResolvedValue([]);
    prismaMock.request.count.mockImplementation(async (args: Args) => (matches(args.where) ? 1 : 0));
    prismaMock.request.updateMany.mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (!matches(where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    prismaMock.audiobook.findFirst.mockResolvedValue({ ...BOOK });
    prismaMock.audiobook.findUnique.mockResolvedValue({ ...BOOK });
    prismaMock.audiobook.update.mockResolvedValue({ ...BOOK });
    prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => (where.key === 'download_dir' ? { value: ROOT.dir } : null));
    prismaMock.user.findUnique.mockResolvedValue({ id: 'admin-1', role: 'admin', plexUsername: 'boss', autoApproveRequests: true, registrationStatus: 'approved', deletedAt: null });
    prismaMock.downloadHistory.findFirst.mockResolvedValue({ id: 'dh-1', torrentUrl: MAGNET, downloadClient: 'qbittorrent', indexerName: 'Idx', torrentName: 'T' });
  });

  it.each(ROUTES)('%s: 409 AccessRequest, nothing written or queued', async (_name, call) => {
    for (const status of ['failed', 'available', 'awaiting_approval', 'denied']) {
      row.status = status;
      const res = await call();
      expect({ status, code: res.status, body: await res.json() }).toEqual({
        status, code: 409,
        body: { error: 'AccessRequest', message: 'This request asks for access to a book already in the library: there is nothing to download.' },
      });
    }
    nothingStarted();
  });

  it('approval grants it: available, never a search or a download', async () => {
    row.status = 'awaiting_approval';
    const { decideRequestApproval } = await import('@/lib/services/request-approval.service');
    const result = await decideRequestApproval({ requestId: 'req-access', action: 'approve', adminId: 'admin-1', via: 'web' });
    expect(result).toMatchObject({ ok: true, status: 'available', accessGranted: true });
    expect(row).toMatchObject({ status: 'available', accessRequest: true });
    expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
    expect(jobQueueMock.addDownloadJob).not.toHaveBeenCalled();
  });

  it('delete removes the row only: no file, library item, library record or download call', async () => {
    row.status = 'available';
    const { deleteRequest } = await import('@/lib/services/request-delete.service');
    expect(await deleteRequest('req-access', 'admin-1')).toMatchObject({ success: true, filesDeleted: false });
    for (const fn of Object.values(forbidden)) expect(fn).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.update).not.toHaveBeenCalled();
  });

  it('the nightly ebook backfill never picks an access request as a parent (its query filters on the flag)', async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    const { processFindMissingEbooks } = await import('@/lib/processors/find-missing-ebooks.processor');
    await processFindMissingEbooks({ jobId: 'job-624' });
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?').replace(/\s+/g, ' ');
    expect(sql.slice(sql.indexOf(' WHERE p.status'), sql.indexOf(' ORDER BY p.created_at'))).toContain('AND p.access_request = false');
  });

  it('the removal sweep clears the flag in its own write (the row it was handed carries none)', async () => {
    const { resetRequestsAfterLibraryRemoval } = await import('@/lib/processors/library-removal');
    const logger = { info: vi.fn() } as never;
    await resetRequestsAfterLibraryRemoval({ title: 'Held', filePath: null, requests: [{ id: 'req-access', status: 'available' }] }, logger);
    expect(prismaMock.request.update).toHaveBeenCalledWith({
      where: { id: 'req-access' },
      data: expect.objectContaining({ status: 'failed', accessRequest: false }),
    });
  });
});

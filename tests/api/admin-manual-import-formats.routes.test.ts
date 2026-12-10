/**
 * Component: Admin Manual Import + Browse API Tests, Opus and raw AAC books (real filesystem)
 * Documentation: documentation/features/manual-import.md
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const requireAuthMock = vi.hoisted(() => vi.fn());
const requireAdminMock = vi.hoisted(() => vi.fn());
const jobQueueMock = vi.hoisted(() => ({ addOrganizeJob: vi.fn(() => Promise.resolve()), hasQueuedImport: vi.fn(async () => false) }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: requireAuthMock,
  requireAdmin: requireAdminMock,
  AuthenticatedRequest: {},
}));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/integrations/audible.service', () => ({
  getAudibleService: () => ({ getAudiobookDetails: vi.fn(async () => null) }),
}));

let root: string;
let book: string;
/** Forward-slash form the routes resolve paths to. */
const fwd = (p: string) => path.resolve(p).replace(/\\/g, '/');

function mkfiles(names: string[]): void {
  fs.mkdirSync(book, { recursive: true });
  names.forEach((name) => fs.writeFileSync(path.join(book, name), 'audio'));
}

async function postImport(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/admin/manual-import/route');
  const response = await POST({
    json: vi.fn().mockResolvedValue({ asin: 'B0E2E62201', ...body }),
    nextUrl: new URL('http://localhost/api/admin/manual-import'),
  } as unknown as Parameters<typeof POST>[0]);
  return { status: response.status, payload: await response.json() };
}

async function browse(dir: string) {
  const { GET } = await import('@/app/api/admin/filesystem/browse/route');
  const url = new URL(`http://localhost/api/admin/filesystem/browse?path=${encodeURIComponent(dir)}`);
  const response = await GET({ nextUrl: url } as unknown as Parameters<typeof GET>[0]);
  return { status: response.status, payload: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-mi-formats-')));
  book = path.join(root, 'Book [B0E2E62201]');
  requireAuthMock.mockImplementation((_req: unknown, handler: (r: unknown) => unknown) => handler({ user: { id: 'admin-1', role: 'admin' } }));
  requireAdminMock.mockImplementation((_req: unknown, handler: () => unknown) => handler());
  prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where?: { key?: string } }) =>
    where?.key === 'download_dir' ? { value: root } : null
  );
  prismaMock.audiobook.findFirst.mockResolvedValue({ id: 'ab-1', audibleAsin: 'B0E2E62201' });
  prismaMock.audiobook.findUnique.mockResolvedValue({
    id: 'ab-1', audibleAsin: 'B0E2E62201', title: 'Book', author: 'Author', series: 'S', year: 2020,
  });
  prismaMock.request.findFirst.mockResolvedValue(null);
  prismaMock.request.create.mockResolvedValue({ id: 'req-1' });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('browse lists Opus and raw AAC files', () => {
  it('lists .opus and .aac files beside the other audio formats (not .wma or other files)', async () => {
    mkfiles(['01.opus', '02.OPUS', '03.aac', '04.ogg', 'cover.jpg', 'notes.txt', 'x.wma']);
    const { status, payload } = await browse(book);
    expect(status).toBe(200);
    expect(payload.audioFiles.map((f: { name: string }) => f.name)).toEqual(['01.opus', '02.OPUS', '03.aac', '04.ogg']);
  });
});

describe('manual import of an Opus-only or AAC-only folder', () => {
  it.each([
    ['Opus', ['01.opus', '02.opus', '03.opus']],
    ['AAC', ['01.aac', '02.aac', '03.aac']],
    ['Ogg (reference)', ['01.ogg', '02.ogg', '03.ogg']],
  ])('queues the organize job for a %s folder', async (_label, names) => {
    mkfiles(names);
    const { status } = await postImport({ folderPath: book });
    expect(status).toBe(200);
    expect(jobQueueMock.addOrganizeJob).toHaveBeenCalledWith('req-1', 'ab-1', fwd(book), undefined, false, undefined);
  });

  it('still refuses a folder that holds no audio format (.wma only)', async () => {
    mkfiles(['01.wma']);
    const { status, payload } = await postImport({ folderPath: book });
    expect(status).toBe(400);
    expect(payload.error).toBe('No audio files found in the selected directory');
    expect(jobQueueMock.addOrganizeJob).not.toHaveBeenCalled();
  });
});

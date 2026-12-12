/**
 * Component: Admin Request External Progress Route Tests
 * Documentation: documentation/backend/services/api-tokens.md
 *
 * Fails on main: the route does not exist.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

let authUser: { id: string; role: string } | null;

const prismaMock = createPrismaMock();
const requireAuthMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/middleware/auth')>()),
  requireAuth: requireAuthMock,
}));

const UPDATED_AT = new Date('2026-12-12T03:00:00Z');

async function put(body: unknown, id = 'req-1') {
  const { PUT } = await import('@/app/api/admin/requests/[id]/external-progress/route');
  const request = new Request(`http://localhost/api/admin/requests/${id}/external-progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = await PUT(request as never, { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  authUser = { id: 'admin-1', role: 'admin' };
  requireAuthMock.mockImplementation((req: Request, handler: (r: unknown) => unknown) =>
    handler(Object.assign(req, { user: authUser })));
  prismaMock.request.findFirst.mockResolvedValue({ id: 'req-1', updatedAt: UPDATED_AT });
  prismaMock.request.update.mockResolvedValue({});
});

describe('PUT /api/admin/requests/:id/external-progress', () => {
  it('saves the note and leaves status, jobs and updatedAt alone', async () => {
    const { status, body } = await put({ source: 'SoulSync', state: 'downloading', message: 'from usenet' });

    expect(status).toBe(200);
    expect(body.externalProgress).toEqual({
      source: 'SoulSync', state: 'downloading', message: 'from usenet', updatedAt: expect.any(String),
    });
    const data = prismaMock.request.update.mock.calls[0][0].data;
    expect(Object.keys(data).sort()).toEqual(['externalProgress', 'updatedAt']);
    expect(data.updatedAt).toBe(UPDATED_AT);
    expect(prismaMock.request.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'req-1', deletedAt: null } }));
  });

  it('state null clears it', async () => {
    const { status, body } = await put({ source: 'SoulSync', state: null });
    expect(status).toBe(200);
    expect(body.externalProgress).toBeNull();
    const { Prisma } = await import('@/generated/prisma');
    expect(prismaMock.request.update.mock.calls[0][0].data.externalProgress).toBe(Prisma.DbNull);
  });

  it('a user (session or user token) is refused before anything is read', async () => {
    authUser = { id: 'user-1', role: 'user' };
    const { status } = await put({ source: 'SoulSync', state: 'searching' });
    expect(status).toBe(403);
    expect(prismaMock.request.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.request.update).not.toHaveBeenCalled();
  });

  it.each([
    [{ source: 'SoulSync', state: 'available' }],          // not a state an outside app reports
    [{ source: '', state: 'searching' }],
    [{ source: 'x'.repeat(41), state: 'searching' }],
    [{ source: 'SoulSync', state: 'searching', message: 'x'.repeat(201) }],
    [{ source: 'SoulSync', state: 'searching', status: 'available' }], // unknown keys refused
    [{ state: 'searching' }],
  ])('a bad body is a 400 and writes nothing: %j', async (body) => {
    const { status, body: out } = await put(body);
    expect(status).toBe(400);
    expect(out.error).toBe('ValidationError');
    expect(prismaMock.request.update).not.toHaveBeenCalled();
  });

  it('an unknown or deleted request: 404, nothing written', async () => {
    prismaMock.request.findFirst.mockResolvedValue(null);
    const { status } = await put({ source: 'SoulSync', state: 'searching' }, 'gone');
    expect(status).toBe(404);
    expect(prismaMock.request.update).not.toHaveBeenCalled();
  });
});

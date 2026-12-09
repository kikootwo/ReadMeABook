/**
 * Component: Report Issue API Tests (linked library item, #639)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * The body may carry the card's `plexGuid` (the library item the card links to); it reaches the
 * service with the card's details. Over-long or empty values are a 400.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const reportIssueMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, handler: (req: unknown) => unknown) => {
    (req as { user?: unknown }).user = { id: 'user-1' };
    return handler(req);
  },
}));
vi.mock('@/lib/utils/logger', () => ({
  RMABLogger: { create: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('@/lib/services/reported-issue.service', async () => {
  class ReportedIssueError extends Error {
    constructor(message: string, public statusCode: number) { super(message); }
  }
  return { reportIssue: reportIssueMock, ReportedIssueError };
});

const { POST } = await import('@/app/api/audiobooks/[asin]/report-issue/route');

const ASIN = 'B0CARDED01';
const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest(`http://localhost/api/audiobooks/${ASIN}/report-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ asin: ASIN }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  reportIssueMock.mockResolvedValue({ id: 'issue-1' });
});

describe('POST /api/audiobooks/:asin/report-issue: plexGuid', () => {
  it('passes the sent plexGuid to the service with the card details', async () => {
    const res = await post({ reason: 'Audio skips', title: 'Card Title', author: 'Card Author', plexGuid: 'library-item-1' });

    expect(res.status).toBe(201);
    expect(reportIssueMock).toHaveBeenCalledWith(ASIN, 'user-1', 'Audio skips', {
      title: 'Card Title',
      author: 'Card Author',
      coverArtUrl: undefined,
      plexGuid: 'library-item-1',
    });
  });

  it('still accepts a body without plexGuid: the service gets no guid and the answer is unchanged', async () => {
    const res = await post({ reason: 'Audio skips', title: 'Card Title' });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ success: true, issue: { id: 'issue-1' } });
    expect(reportIssueMock).toHaveBeenCalledTimes(1);
    expect(reportIssueMock).toHaveBeenCalledWith(ASIN, 'user-1', 'Audio skips', { title: 'Card Title', author: undefined, coverArtUrl: undefined });
    expect(reportIssueMock.mock.calls[0][3].plexGuid).toBeUndefined();
  });

  it('rejects an over-long plexGuid with a 400 and no report', async () => {
    const res = await post({ reason: 'Audio skips', plexGuid: 'a'.repeat(501) });

    expect(res.status).toBe(400);
    expect(reportIssueMock).not.toHaveBeenCalled();
  });

  it('rejects an empty plexGuid with a 400 and no report', async () => {
    const res = await post({ reason: 'Audio skips', plexGuid: '' });

    expect(res.status).toBe(400);
    expect(reportIssueMock).not.toHaveBeenCalled();
  });
});

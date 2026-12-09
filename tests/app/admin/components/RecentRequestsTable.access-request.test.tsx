/**
 * Component: Recent Requests Table, access requests (book already in the library)
 * Documentation: documentation/admin-features/request-deletion.md
 *
 * The row carries the "Access request" pill; its delete dialog promises no file deletion. The toast
 * says what the server's answer says was done: its access request answer is the success toast
 * "Access request deleted. The book stays in the library."; any other kept-files answer is today's
 * warning. Other rows: today's dialog.
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const useSWRMock = vi.hoisted(() => vi.fn());
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/admin',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('swr', () => ({ default: useSWRMock, mutate: vi.fn() }));
vi.mock('@/lib/utils/api', () => ({ fetchWithAuth: fetchWithAuthMock, authenticatedFetcher: vi.fn() }));
vi.mock('@/components/ui/Toast', () => ({ useToast: () => toast }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => false }));
vi.mock('@/app/admin/components/RequestActionsDropdown', () => ({
  RequestActionsDropdown: (props: { request: { requestId: string; title: string }; onDelete: (id: string, title: string) => void }) => (
    <button type="button" onClick={() => props.onDelete(props.request.requestId, props.request.title)}>Delete {props.request.requestId}</button>
  ),
}));
vi.mock('@/components/audiobooks/AudiobookDetailsModal', () => ({ AudiobookDetailsModal: () => null }));

const { RecentRequestsTable } = await import('@/app/admin/components/RecentRequestsTable');

const row = (requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId, asin: `ASIN-${requestId}`, title: `Book ${requestId}`, author: 'Author', status: 'available', type: 'audiobook',
  userId: 'user-1', user: 'Reader', createdAt: new Date('2024-01-01T00:00:00Z'), completedAt: null, errorMessage: null, ...extra,
});
const ACCESS_TEXT = 'This removes the access request only. The book stays in the library.';
const KEPT = 'it is an access request: the book stays in the library';
const ACCESS_TOAST = 'Access request deleted. The book stays in the library.';

const deleteResponse = (details: Record<string, unknown>) => ({ ok: true, json: async () => ({ success: true, message: 'm', details }) });

beforeEach(() => {
  vi.clearAllMocks();
  useSWRMock.mockImplementation((url: string) => {
    if (url?.includes('/api/admin/requests')) {
      const requests = [row('req-access', { accessRequest: true }), row('req-plain', { accessRequest: false }), row('req-old')];
      return { data: { requests, total: 3, page: 1, pageSize: 25, totalPages: 1 }, error: null, isLoading: false, mutate: vi.fn() };
    }
    if (url === '/api/admin/users') return { data: { users: [] }, error: null, isLoading: false };
    return { data: null, error: null, isLoading: false };
  });
});

async function confirmDelete() {
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await act(async () => {});
}

describe('RecentRequestsTable access requests', () => {
  it('the Access request pill shows only on the access request row', () => {
    render(<RecentRequestsTable />);

    expect(screen.getAllByText('Access request')).toHaveLength(1);
    expect(screen.getByText('Access request').closest('tr')?.textContent).toContain('Book req-access');
  });

  it('delete dialog for an access request: removes the request only, no file deletion promised', () => {
    render(<RecentRequestsTable />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete req-access' }));

    expect(screen.getByText(ACCESS_TEXT)).toBeTruthy();
    expect(screen.queryByText('Delete files from the media directory')).toBeNull();
    expect(screen.queryByText(/torrent seeding/)).toBeNull();
  });

  it.each(['req-access', 'req-plain'])('%s: the server\'s access request answer is the access request success toast, not the 10-second warning', async (id) => {
    fetchWithAuthMock.mockResolvedValue(deleteResponse({ filesDeleted: false, filesKeptReason: KEPT }));
    render(<RecentRequestsTable />);

    fireEvent.click(screen.getByRole('button', { name: `Delete ${id}` }));
    await confirmDelete();

    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/api/admin/requests/${id}`, expect.objectContaining({ method: 'DELETE' }));
    expect(toast.success).toHaveBeenCalledWith(ACCESS_TOAST);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('an access request row whose answer keeps files for another reason: today\'s warning (the answer wins)', async () => {
    fetchWithAuthMock.mockResolvedValue(deleteResponse({ filesKeptReason: 'another request still uses them' }));
    render(<RecentRequestsTable />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete req-access' }));
    await confirmDelete();

    expect(toast.warning).toHaveBeenCalledWith('Request deleted; files kept: another request still uses them', 10000);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('an access request row whose answer carries no kept-files reason: the plain success toast', async () => {
    fetchWithAuthMock.mockResolvedValue(deleteResponse({ filesDeleted: false }));
    render(<RecentRequestsTable />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete req-access' }));
    await confirmDelete();

    expect(toast.success).toHaveBeenCalledWith('Request deleted successfully');
  });

  it('the access request reason the table recognises is the server\'s own constant', async () => {
    const { ACCESS_REQUEST_KEPT_REASON } = await import('@/lib/constants/access-request');
    expect(ACCESS_REQUEST_KEPT_REASON).toBe(KEPT);
  });

  it.each(['req-plain', 'req-old'])('%s: today\'s dialog and today\'s kept-files warning', async (id) => {
    fetchWithAuthMock.mockResolvedValue(deleteResponse({ filesKeptReason: 'another request still uses them' }));
    render(<RecentRequestsTable />);

    fireEvent.click(screen.getByRole('button', { name: `Delete ${id}` }));
    expect(screen.getByText('Delete files from the media directory')).toBeTruthy();
    expect(screen.queryByText(ACCESS_TEXT)).toBeNull();
    await confirmDelete();

    expect(toast.warning).toHaveBeenCalledWith('Request deleted; files kept: another request still uses them', 10000);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

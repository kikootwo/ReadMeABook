/**
 * Component: Nothing that starts work on an access request (approval card, requests table actions, details modal, My Requests)
 * Documentation: documentation/frontend/components.md
 *
 * Every route that starts work answers 409 for an access request (the Explicit route 403), admins
 * included, so no screen offers search, a release pick, Add Torrent, Retry Download, the ebook
 * actions, Manual Import or the Explicit mark for one; other requests keep every action.
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const swrState = vi.hoisted(() => new Map<string, { data?: unknown }>());
const explicitMark = vi.hoisted(() => ({ on: false }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/admin',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('swr', () => ({ default: (key: string) => swrState.get(key) || { data: undefined, error: undefined, mutate: vi.fn() }, mutate: vi.fn() }));
vi.mock('@/lib/utils/api', () => ({ authenticatedFetcher: vi.fn(), fetchJSON: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('@/components/ui/Toast', () => ({
  ToastProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ squareCovers: false }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'admin-1', username: 'admin', role: 'admin' } }) }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => explicitMark.on, useSetExplicit: () => ({ setExplicit: vi.fn(), isLoading: false }) }));
vi.mock('@/components/requests/InteractiveTorrentSearchModal', () => ({ InteractiveTorrentSearchModal: () => null }));
vi.mock('@/hooks/useSmartDropdownPosition', () => ({
  useSmartDropdownPosition: () => ({ containerRef: { current: null }, dropdownRef: { current: null }, positionAbove: false, style: { position: 'fixed', top: 0, left: 0 } }),
}));
vi.mock('@/app/admin/components/AdjustSearchTermsModal', () => ({ AdjustSearchTermsModal: () => null }));
vi.mock('@/lib/hooks/useAudiobooks', () => ({
  useAudiobookDetails: () => ({ audiobook: { asin: 'ASIN1', title: 'Book', author: 'Author', description: '' }, isLoading: false, error: null }),
}));
vi.mock('@/lib/hooks/useRequests', () => ({
  useCreateRequest: () => ({ createRequest: vi.fn(), isLoading: false }),
  useCancelRequest: () => ({ cancelRequest: vi.fn(), isLoading: false }),
  useEbookStatus: () => ({ ebookStatus: null, revalidate: vi.fn() }),
  useDownloadStatus: () => ({ downloadAvailable: false, requestId: null }),
  useFetchEbookByAsin: () => ({ fetchEbook: vi.fn(), isLoading: false }),
}));
vi.mock('@/lib/hooks/useIgnoredAudiobooks', () => ({
  useIsIgnored: () => ({ isIgnored: false, ignoredId: null, isLoading: true }),
  useToggleIgnore: () => ({ addIgnore: vi.fn(), removeIgnore: vi.fn() }),
}));
vi.mock('next/image', () => ({ __esModule: true, default: () => null }));

const { RequestActionsDropdown } = await import('@/app/admin/components/RequestActionsDropdown');
const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');
const { default: AdminDashboard } = await import('@/app/admin/page');
const { RequestCard } = await import('@/components/requests/RequestCard');

beforeEach(() => {
  swrState.clear();
  explicitMark.on = false;
});

describe('RequestActionsDropdown', () => {
  const open = (accessRequest?: boolean) => {
    render(
      <RequestActionsDropdown
        request={{ requestId: 'r1', title: 'Book', author: 'A', status: 'failed', accessRequest }}
        onManualSearch={vi.fn()} onCancel={vi.fn()} onDelete={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
  };

  it('an access request: no Manual Search, Interactive Search or Adjust Search Terms; Delete stays', () => {
    open(true);
    for (const label of ['Manual Search', 'Interactive Search', 'Adjust Search Terms']) expect(screen.queryByText(label)).toBeNull();
    expect(screen.getByText('Delete Request')).toBeTruthy();
  });

  it.each([[undefined], [false]])('accessRequest %s: the search actions as before', (accessRequest) => {
    open(accessRequest);
    for (const label of ['Manual Search', 'Interactive Search', 'Adjust Search Terms']) expect(screen.getByText(label)).toBeTruthy();
  });

  const openWith = (accessRequest: boolean | undefined, status: string) => {
    render(
      <RequestActionsDropdown
        request={{ requestId: 'r1', title: 'Book', author: 'A', status, accessRequest, downloadAttempts: 1, asin: 'ASIN1' }}
        onManualSearch={vi.fn()} onCancel={vi.fn()} onDelete={vi.fn()} onRetryDownload={vi.fn()} onFetchEbook={vi.fn()}
        showExplicit ebookSidecarEnabled
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
  };
  const STARTS_WORK = { failed: ['Add Torrent', 'Mark explicit', 'Retry Download'], available: ['Grab Ebook', 'Interactive Search Ebook'] } as const;

  it.each(Object.entries(STARTS_WORK))('an access request (%s): nothing that starts work (%j)', (status, labels) => {
    openWith(true, status);
    for (const label of labels) expect(screen.queryByText(label)).toBeNull();
    expect(screen.getByText('Delete Request')).toBeTruthy();
  });

  it.each(Object.entries(STARTS_WORK))('an ordinary request (%s): the same actions as before (%j)', (status, labels) => {
    openWith(undefined, status);
    for (const label of labels) expect(screen.getByText(label)).toBeTruthy();
  });
});

describe('RequestCard (My Requests): the Explicit control', () => {
  const card = { id: 'r1', status: 'awaiting_approval', progress: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), audiobook: { id: 'b1', title: 'Book', author: 'A' } };

  it.each([
    [true, 0],
    [undefined, 1],
    [false, 1],
  ])('accessRequest %s: Explicit checkboxes %i', (accessRequest, count) => {
    explicitMark.on = true;
    render(<RequestCard request={{ ...card, accessRequest }} />);
    expect(screen.queryAllByRole('checkbox', { name: /Explicit/ })).toHaveLength(count);
  });
});

describe('AudiobookDetailsModal opened for a request', () => {
  it.each([
    [true, 0],
    [false, 1],
  ])('accessRequest %s: Interactive Search buttons %i', async (accessRequest, count) => {
    render(<AudiobookDetailsModal asin="ASIN1" isOpen={true} onClose={vi.fn()} requestStatus="awaiting_approval" requestId="r1" requestedByUserId="u1" accessRequest={accessRequest} />);
    await act(async () => {});
    expect(screen.queryAllByTitle('Interactive Search')).toHaveLength(count);
  });

  it.each([
    [true, 'awaiting_approval', 0],
    [true, 'denied', 0],
    [false, 'awaiting_approval', 1],
    [false, 'denied', 1],
  ])('accessRequest %s, %s: Manual Import buttons %i (admin)', async (accessRequest, requestStatus, count) => {
    render(<AudiobookDetailsModal asin="ASIN1" isOpen={true} onClose={vi.fn()} requestStatus={requestStatus} requestId="r1" requestedByUserId="u1" accessRequest={accessRequest} />);
    await act(async () => {});
    expect(screen.queryAllByTitle('Manual Import')).toHaveLength(count);
  });
});

describe('dashboard approval cards', () => {
  it('Search shows on a normal request card only; Approve and Deny on both', async () => {
    swrState.set('/api/admin/metrics', { data: { totalRequests: 2, activeDownloads: 0, completedLast30Days: 0, failedLast30Days: 0, totalUsers: 2, systemHealth: { status: 'healthy', issues: [] } } });
    swrState.set('/api/admin/downloads/active', { data: { downloads: [] } });
    swrState.set('/api/admin/requests?page=1&pageSize=25&search=&status=all&type=all&userId=&sortBy=createdAt&sortOrder=desc', { data: { requests: [], total: 0, page: 1, pageSize: 25, totalPages: 0 } });
    swrState.set('/api/admin/users', { data: { users: [] } });
    swrState.set('/api/admin/settings', { data: { ebook: { enabled: false } } });
    swrState.set('/api/admin/requests/pending-approval', {
      data: {
        requests: [
          { id: 'p1', type: 'audiobook', createdAt: new Date().toISOString(), selectedTorrent: null, accessRequest: true, audiobook: { title: 'Access Book', author: 'A', coverArtUrl: null, audibleAsin: null }, user: { id: 'u1', plexUsername: 'carol', avatarUrl: null } },
          { id: 'p2', type: 'audiobook', createdAt: new Date().toISOString(), selectedTorrent: null, audiobook: { title: 'Plain Book', author: 'A', coverArtUrl: null, audibleAsin: null }, user: { id: 'u2', plexUsername: 'erin', avatarUrl: null } },
        ],
      },
    });
    render(<AdminDashboard />);

    const actions = await screen.findAllByTestId('approval-actions');
    const names = actions.map((a) => Array.from(a.querySelectorAll('button')).map((b) => b.textContent?.trim()));
    expect(names).toEqual([['Approve', 'Deny'], ['Approve', 'Search', 'Deny']]);
  });
});

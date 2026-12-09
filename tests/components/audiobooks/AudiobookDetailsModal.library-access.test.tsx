/**
 * Component: Audiobook Details Modal, access requests for a book already in the library
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createRequestMock = vi.hoisted(() => vi.fn());

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1', username: 'carol', role: 'user' } }) }));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ squareCovers: false }) }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => true, useSetExplicit: () => ({ setExplicit: vi.fn(), isLoading: false }) }));
vi.mock('@/lib/hooks/useAudiobooks', () => ({
  useAudiobookDetails: () => ({ audiobook: { asin: 'ASIN1', title: 'Book', author: 'Author', description: '' }, isLoading: false, error: null }),
}));
vi.mock('@/lib/hooks/useRequests', () => ({
  useCreateRequest: () => ({ createRequest: createRequestMock, isLoading: false }),
  useEbookStatus: () => ({ ebookStatus: null, revalidate: vi.fn() }),
  useDownloadStatus: () => ({ downloadAvailable: false, requestId: null }),
  useFetchEbookByAsin: () => ({ fetchEbook: vi.fn(), isLoading: false }),
}));
vi.mock('@/lib/hooks/useIgnoredAudiobooks', () => ({
  useIsIgnored: () => ({ isIgnored: false, ignoredId: null, isLoading: true }),
  useToggleIgnore: () => ({ addIgnore: vi.fn(), removeIgnore: vi.fn() }),
}));
vi.mock('@/components/requests/InteractiveTorrentSearchModal', () => ({ InteractiveTorrentSearchModal: () => null }));
vi.mock('next/image', () => ({ __esModule: true, default: () => null }));

const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

const MAIN_IN_LIBRARY = 'w-full py-3 px-4 rounded-xl font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-900/30';

async function open(props: Partial<React.ComponentProps<typeof AudiobookDetailsModal>> = {}) {
  render(<AudiobookDetailsModal asin="ASIN1" isOpen={true} onClose={vi.fn()} isAvailable={true} requestStatus="available" {...props} />);
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => vi.useRealTimers());

describe('AudiobookDetailsModal library access', () => {
  it('no libraryAccess (tagging off): main\'s disabled In Your Library, no Explicit box, no Interactive Search', async () => {
    await open();

    const button = screen.getByRole('button', { name: 'In Your Library' });
    expect(button).toBeDisabled();
    expect(button.className).toBe(MAIN_IN_LIBRARY);
    expect(screen.queryByRole('checkbox', { name: /Explicit/ })).toBeNull();
    expect(screen.queryByTitle('Interactive Search')).toBeNull();
  });

  it('request: Request Audiobook makes the request (no Explicit box), reports Access Requested and closes', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'awaiting_approval', accessRequest: true });
    const onLibraryAccessChange = vi.fn();
    const onClose = vi.fn();
    const onRequestSuccess = vi.fn();
    await open({ libraryAccess: 'request', onLibraryAccessChange, onClose, onRequestSuccess });

    expect(screen.queryByRole('checkbox', { name: /Explicit/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(createRequestMock).toHaveBeenCalledWith(expect.objectContaining({ asin: 'ASIN1' }));
    expect(onLibraryAccessChange).toHaveBeenCalledWith('requested');
    expect(screen.getByText('Access requested')).toBeTruthy();
    expect(onRequestSuccess).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1600); });
    expect(onClose).toHaveBeenCalled();
  });

  it('granted at once: toast "Access granted", state cleared', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'available', accessRequest: true });
    const onLibraryAccessChange = vi.fn();
    await open({ libraryAccess: 'request', onLibraryAccessChange });

    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(onLibraryAccessChange).toHaveBeenCalledWith(null);
    expect(screen.getByText('Access granted')).toBeTruthy();
  });

  it.each([
    ['requested', 'Access Requested'],
    ['denied', 'Access Denied'],
  ] as const)('%s: disabled %s', async (access, label) => {
    await open({ libraryAccess: access });

    expect(screen.getByRole('button', { name: label })).toBeDisabled();
  });

  it('libraryAccess is ignored for a book not in the library (the usual Request)', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'pending' });
    await open({ isAvailable: false, requestStatus: null, libraryAccess: 'requested' });

    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(createRequestMock).toHaveBeenCalledWith(expect.anything(), { explicit: false });
    expect(screen.queryByText('Access Requested')).toBeNull();
  });
});

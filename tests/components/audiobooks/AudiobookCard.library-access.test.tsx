/**
 * Component: Audiobook Card, access requests for a book already in the library
 * Documentation: documentation/frontend/components.md
 *
 * Only a card whose libraryAccess is 'request' (own ASIN in the library, requester tags on) offers
 * Request; without the field the card is main's.
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createRequestMock = vi.hoisted(() => vi.fn());
const modalProps = vi.hoisted(() => vi.fn());

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1', username: 'carol' } }) }));
vi.mock('@/lib/hooks/useRequests', () => ({
  useCreateRequest: () => ({ createRequest: createRequestMock, isLoading: false }),
}));
vi.mock('@/components/audiobooks/AudiobookDetailsModal', () => ({
  AudiobookDetailsModal: (props: { libraryAccess?: string | null; isAvailable?: boolean; requestStatus?: string }) => {
    modalProps(props);
    return <div data-testid="details-modal" data-access={String(props.libraryAccess)} />;
  },
}));
vi.mock('next/image', () => ({ __esModule: true, default: () => null }));

const { AudiobookCard } = await import('@/components/audiobooks/AudiobookCard');

const inLibrary = { asin: 'ASIN1', title: 'Book', author: 'Author', isAvailable: true, requestStatus: 'available' };
const MAIN_OVERLAY = 'w-full py-2.5 px-4 rounded-xl font-semibold text-sm text-center bg-emerald-500 text-white backdrop-blur-md shadow-lg shadow-emerald-500/25';

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

async function pressRequest() {
  fireEvent.click(screen.getByRole('button', { name: 'Request' }));
  await act(async () => {});
}

describe('AudiobookCard library access', () => {
  it('no libraryAccess (tagging off): main\'s In Your Library overlay, no Request button', () => {
    render(<AudiobookCard audiobook={inLibrary} />);

    const overlay = screen.getByText('In Your Library');
    expect(overlay.className).toBe(MAIN_OVERLAY);
    expect(screen.queryByRole('button', { name: 'Request' })).toBeNull();
    expect(screen.getByTestId('details-modal').dataset.access).toBe('null');
  });

  it('request: Request makes an access request; waiting → Access Requested and toast "Access requested"', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'awaiting_approval', accessRequest: true });
    const onRequestSuccess = vi.fn();
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} onRequestSuccess={onRequestSuccess} />);

    await pressRequest();

    expect(createRequestMock).toHaveBeenCalledWith(expect.objectContaining({ asin: 'ASIN1' }));
    expect(screen.getByText('Access Requested').className).toContain('bg-blue-500');
    expect(screen.getByText('Access requested')).toBeTruthy();
    expect(screen.queryByText('Request created!')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request' })).toBeNull();
    expect(screen.getByTestId('details-modal').dataset.access).toBe('requested');
    expect(onRequestSuccess).toHaveBeenCalledTimes(1);
  });

  it('request granted at once: back to In Your Library, toast "Access granted"', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'available', accessRequest: true });
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);

    await pressRequest();

    expect(screen.getByText('In Your Library').className).toBe(MAIN_OVERLAY);
    expect(screen.getByText('Access granted')).toBeTruthy();
    expect(screen.getByTestId('details-modal').dataset.access).toBe('null');
  });

  it.each([
    ['requested', 'Access Requested', 'bg-blue-500'],
    ['denied', 'Access Denied', 'bg-red-500'],
  ] as const)('%s: %s overlay, no Request button', (access, label, tone) => {
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: access }} />);

    expect(screen.getByText(label).className).toContain(tone);
    expect(screen.queryByRole('button', { name: 'Request' })).toBeNull();
  });

  it('libraryAccess on a card that is not in the library changes nothing (a normal Request)', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'pending' });
    render(<AudiobookCard audiobook={{ asin: 'ASIN2', title: 'B', author: 'A', libraryAccess: 'request' }} />);

    await pressRequest();

    expect(screen.getByText('Request created!')).toBeTruthy();
    expect(screen.getByText('Requested')).toBeTruthy();
  });

  it.each([
    ['requested', 'bg-blue-400'],
    ['denied', 'bg-red-400'],
  ] as const)('%s: the cover takes main\'s tone for that request state (%s dot), nothing emerald', (access, dot) => {
    const { container } = render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: access }} />);

    expect(container.querySelector('[class*="emerald"]')).toBeNull();
    expect(container.querySelector(`.${dot}`)).not.toBeNull();
  });

  it('request: no dot and no ring, as main\'s requestable book (no fall back to emerald)', () => {
    const { container } = render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);

    expect(container.querySelector('[class*="emerald"]')).toBeNull();
    expect(container.querySelector('div.absolute.top-3.right-3.rounded-full, .ring-2')).toBeNull();
  });

  it('no libraryAccess: main\'s emerald ring and dot', () => {
    const { container } = render(<AudiobookCard audiobook={inLibrary} />);

    expect(container.querySelector('[class*="ring-emerald"]')).not.toBeNull();
    expect(container.querySelector('.bg-emerald-400')).not.toBeNull();
  });

  it('the server made an ordinary request instead (the book left the library): Requested, toast "Request created!"', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'pending', accessRequest: false });
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);

    await pressRequest();

    expect(screen.getByText('Request created!')).toBeTruthy();
    expect(screen.getByText('Requested').className).toContain('bg-blue-500');
    expect(screen.queryByText('Access Requested')).toBeNull();
    expect(screen.queryByText('Access requested')).toBeNull();
    expect(modalProps.mock.calls.at(-1)![0]).toMatchObject({ isAvailable: false, requestStatus: 'pending' });
  });

  it('the modal reports an ordinary request back to the card: Requested', () => {
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);
    const { onLibraryAccessChange } = modalProps.mock.calls.at(-1)![0] as { onLibraryAccessChange: (a: string | null) => void };

    act(() => onLibraryAccessChange('ordinary'));

    expect(screen.getByText('Requested')).toBeTruthy();
    expect(modalProps.mock.calls.at(-1)![0]).toMatchObject({ isAvailable: false, requestStatus: 'pending' });
  });

  it('the modal reports a state change back to the card', async () => {
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);
    const { onLibraryAccessChange } = modalProps.mock.calls.at(-1)![0] as { onLibraryAccessChange: (a: string | null) => void };

    act(() => onLibraryAccessChange('requested'));

    expect(screen.getByText('Access Requested')).toBeTruthy();
  });
});

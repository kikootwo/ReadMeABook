/**
 * Component: Library Access Button tests (details modal, book already in the library)
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const createRequestMock = vi.hoisted(() => vi.fn());
const hookState = vi.hoisted(() => ({ isLoading: false }));

vi.mock('@/lib/hooks/useRequests', () => ({
  useCreateRequest: () => ({ createRequest: createRequestMock, isLoading: hookState.isLoading }),
}));

const { LibraryAccessButton, libraryAccessOverlay, accessAfterRequest, libraryAccessTone, libraryAccessRing } = await import('@/components/audiobooks/LibraryAccessButton');

const book = { asin: 'ASIN1', title: 'Book', author: 'Author' };
// main's exact markup for a book in the library (AudiobookDetailsModal before access requests)
const MAIN_IN_LIBRARY = 'w-full py-3 px-4 rounded-xl font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-900/30';
const MAIN_OVERLAY = 'w-full py-2.5 px-4 rounded-xl font-semibold text-sm text-center bg-emerald-500 text-white backdrop-blur-md shadow-lg shadow-emerald-500/25';

beforeEach(() => {
  vi.clearAllMocks();
  hookState.isLoading = false;
});

describe('LibraryAccessButton', () => {
  it.each([[undefined], [null]])('no access state (%s) renders main\'s disabled In Your Library button', (access) => {
    const { container } = render(<LibraryAccessButton audiobook={book} access={access} onNotify={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'In Your Library' });

    expect(button).toBeDisabled();
    expect(button.className).toBe(MAIN_IN_LIBRARY);
    expect(container.innerHTML).toBe(`<button disabled="" class="${MAIN_IN_LIBRARY}">In Your Library</button>`);
  });

  it('request: an enabled Request Audiobook button', () => {
    render(<LibraryAccessButton audiobook={book} access="request" onNotify={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Request Audiobook' })).toBeEnabled();
  });

  it('request while the request is sent: disabled, Requesting...', () => {
    hookState.isLoading = true;
    render(<LibraryAccessButton audiobook={book} access="request" onNotify={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Requesting...' })).toBeDisabled();
  });

  it.each([
    ['requested', 'Access Requested', 'text-blue-700'],
    ['denied', 'Access Denied', 'text-red-700'],
  ] as const)('%s: disabled %s', (access, label, tone) => {
    render(<LibraryAccessButton audiobook={book} access={access} onNotify={vi.fn()} />);
    const button = screen.getByRole('button', { name: label });

    expect(button).toBeDisabled();
    expect(button.className).toContain(tone);
  });

  it('Request waiting for approval: reports requested, toast "Access requested"', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'awaiting_approval', accessRequest: true });
    const onAccessChange = vi.fn();
    const onNotify = vi.fn();
    const onRequested = vi.fn();
    render(<LibraryAccessButton audiobook={book} access="request" onAccessChange={onAccessChange} onNotify={onNotify} onRequested={onRequested} />);

    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(createRequestMock).toHaveBeenCalledWith(book);
    expect(onAccessChange).toHaveBeenCalledWith('requested');
    expect(onNotify).toHaveBeenCalledWith('Access requested');
    expect(onRequested).toHaveBeenCalledTimes(1);
  });

  it('Request granted at once (auto-approved): reports no state, toast "Access granted"', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'available', accessRequest: true });
    const onAccessChange = vi.fn();
    const onNotify = vi.fn();
    render(<LibraryAccessButton audiobook={book} access="request" onAccessChange={onAccessChange} onNotify={onNotify} />);

    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(onAccessChange).toHaveBeenCalledWith(null);
    expect(onNotify).toHaveBeenCalledWith('Access granted');
  });

  it('the server made an ordinary request instead (the book left the library): reports ordinary, toast "Request created!"', async () => {
    createRequestMock.mockResolvedValue({ id: 'r1', status: 'pending', accessRequest: false });
    const onAccessChange = vi.fn();
    const onNotify = vi.fn();
    render(<LibraryAccessButton audiobook={book} access="request" onAccessChange={onAccessChange} onNotify={onNotify} />);

    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(onAccessChange).toHaveBeenCalledWith('ordinary');
    expect(onNotify).toHaveBeenCalledWith('Request created!');
  });

  it('a refused request shows the server message as an error and changes no state', async () => {
    createRequestMock.mockRejectedValue(new Error("This audiobook is already in the library, but access can't be requested for your account."));
    const onAccessChange = vi.fn();
    const onNotify = vi.fn();
    const onRequested = vi.fn();
    render(<LibraryAccessButton audiobook={book} access="request" onAccessChange={onAccessChange} onNotify={onNotify} onRequested={onRequested} />);

    fireEvent.click(screen.getByRole('button', { name: 'Request Audiobook' }));
    await act(async () => {});

    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("access can't be requested"), 'error');
    expect(onAccessChange).not.toHaveBeenCalled();
    expect(onRequested).not.toHaveBeenCalled();
  });
});

describe('libraryAccessOverlay (card hover overlay)', () => {
  it.each([[undefined], [null], ['request' as const]])('%s: main\'s In Your Library overlay', (access) => {
    expect(libraryAccessOverlay(access)).toEqual({ label: 'In Your Library', className: MAIN_OVERLAY });
  });

  it('requested: blue Access Requested; denied: red Access Denied', () => {
    expect(libraryAccessOverlay('requested').label).toBe('Access Requested');
    expect(libraryAccessOverlay('requested').className).toContain('bg-blue-500');
    expect(libraryAccessOverlay('denied').label).toBe('Access Denied');
    expect(libraryAccessOverlay('denied').className).toContain('bg-red-500');
  });

  it('accessAfterRequest: an access request available is granted, waiting is requested; anything else is an ordinary request', () => {
    expect(accessAfterRequest({ status: 'available', accessRequest: true })).toBeNull();
    expect(accessAfterRequest({ status: 'awaiting_approval', accessRequest: true })).toBe('requested');
    expect(accessAfterRequest({ status: 'pending', accessRequest: false })).toBe('ordinary');
    expect(accessAfterRequest({ status: 'awaiting_approval' })).toBe('ordinary');
    expect(accessAfterRequest({ status: 'available' })).toBe('ordinary');
    expect(accessAfterRequest(undefined)).toBe('ordinary');
  });
});

describe('the tone of a library book the caller has no access to', () => {
  it('card tone: none for request (main\'s requestable book), blue for requested, red for denied (main\'s pending, denied), none without a state', () => {
    expect([libraryAccessTone('request'), libraryAccessTone('requested'), libraryAccessTone('denied')]).toEqual([null, 'blue', 'red']);
    expect([libraryAccessTone(null), libraryAccessTone(undefined)]).toEqual([null, null]);
  });

  it('details window cover ring: main\'s emerald without a state, none in any no-access state (main rings only a book you have)', () => {
    expect(libraryAccessRing(null)).toBe('ring-2 ring-emerald-400/60');
    expect(libraryAccessRing(undefined)).toBe('ring-2 ring-emerald-400/60');
    expect([libraryAccessRing('request'), libraryAccessRing('requested'), libraryAccessRing('denied')]).toEqual(['', '', '']);
  });
});

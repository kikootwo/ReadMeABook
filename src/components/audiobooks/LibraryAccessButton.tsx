/**
 * Component: Library Access Button (details modal, book already in the library)
 * Documentation: documentation/frontend/components.md
 *
 * Without an access state (requester tags off, or the caller has access): main's "In Your Library".
 * With Audiobookshelf requester tags on, the caller's state for a book whose own ASIN is in the
 * library: "Request Audiobook" (makes an access request: no download), "Access Requested" or
 * "Access Denied". The card's hover overlay uses libraryAccessOverlay for the same states.
 */

'use client';

import React from 'react';
import { useCreateRequest } from '@/lib/hooks/useRequests';
import type { Audiobook } from '@/lib/hooks/useAudiobooks';

export type LibraryAccess = NonNullable<Audiobook['libraryAccess']>;
/** After Request on a library book: a state, null (granted at once), or 'ordinary' (the server made an ordinary request) */
export type AccessOutcome = LibraryAccess | null | 'ordinary';

/**
 * The caller's state after Request on a library book, read from the created request: an access request
 * granted at once (auto-approved) leaves no state; one waiting is 'requested'. Anything else is an ordinary
 * request (the book left the library in between): the card and window show the ordinary requested state.
 */
export function accessAfterRequest(created: { status?: string; accessRequest?: boolean } | null | undefined): AccessOutcome {
  if (created?.accessRequest !== true) return 'ordinary';
  return created.status === 'available' ? null : 'requested';
}

export function accessToast(outcome: AccessOutcome): string {
  if (outcome === 'ordinary') return 'Request created!';
  return outcome === null ? 'Access granted' : 'Access requested';
}

/** Card cover tone while the caller has no access: blue (request, requested), red (denied); none = the book's own tone */
export function libraryAccessTone(access: LibraryAccess | null | undefined): 'blue' | 'red' | null {
  if (!access) return null;
  return access === 'denied' ? 'red' : 'blue';
}

/** Details window cover ring of a library book: main's emerald, or the access tone while the caller has no access */
export function libraryAccessRing(access: LibraryAccess | null | undefined): string {
  const tone = libraryAccessTone(access); // full class names: Tailwind only builds the ones it finds written out
  if (tone === 'red') return 'ring-2 ring-red-400/60';
  return tone === 'blue' ? 'ring-2 ring-blue-400/60' : 'ring-2 ring-emerald-400/60';
}

const OVERLAY_BASE = 'w-full py-2.5 px-4 rounded-xl font-semibold text-sm text-center';

/** Card hover overlay for a library book that offers no Request button; no state = main's markup */
export function libraryAccessOverlay(access: LibraryAccess | null | undefined): { label: string; className: string } {
  if (access === 'requested') {
    return { label: 'Access Requested', className: `${OVERLAY_BASE} bg-blue-500 text-white backdrop-blur-md shadow-lg shadow-blue-500/25` };
  }
  if (access === 'denied') {
    return { label: 'Access Denied', className: `${OVERLAY_BASE} bg-red-500 text-white backdrop-blur-md shadow-lg shadow-red-500/25` };
  }
  return { label: 'In Your Library', className: `${OVERLAY_BASE} bg-emerald-500 text-white backdrop-blur-md shadow-lg shadow-emerald-500/25` };
}

interface LibraryAccessButtonProps {
  /** The book as the details modal loaded it (what POST /api/requests takes) */
  audiobook: Audiobook | null;
  access?: LibraryAccess | null;
  onAccessChange?: (outcome: AccessOutcome) => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
  /** After an access request was made (the modal closes as it does after a request) */
  onRequested?: () => void;
}

export function LibraryAccessButton({ audiobook, access = null, onAccessChange, onNotify, onRequested }: LibraryAccessButtonProps) {
  const { createRequest, isLoading } = useCreateRequest();

  const handleRequest = async () => {
    if (!audiobook) return;
    try {
      const next = accessAfterRequest(await createRequest(audiobook));
      onAccessChange?.(next);
      onNotify(accessToast(next));
      onRequested?.();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to create request', 'error');
    }
  };

  if (access === 'request') {
    return (
      <button
        onClick={handleRequest}
        disabled={isLoading || !audiobook}
        className="w-full py-3 px-4 rounded-xl font-semibold text-white bg-blue-600 hover:bg-blue-700 active:scale-[0.98] transition-all disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isLoading ? (
          <span className="flex items-center justify-center gap-2">
            <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            Requesting...
          </span>
        ) : 'Request Audiobook'}
      </button>
    );
  }
  if (access === 'requested') {
    return (
      <button disabled className="w-full py-3 px-4 rounded-xl font-semibold text-blue-700 dark:text-blue-400 bg-blue-100 dark:bg-blue-900/30">
        Access Requested
      </button>
    );
  }
  if (access === 'denied') {
    return (
      <button disabled className="w-full py-3 px-4 rounded-xl font-semibold text-red-700 dark:text-red-400 bg-red-100 dark:bg-red-900/30">
        Access Denied
      </button>
    );
  }
  return (
    <button
      disabled
      className="w-full py-3 px-4 rounded-xl font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-900/30"
    >
      In Your Library
    </button>
  );
}

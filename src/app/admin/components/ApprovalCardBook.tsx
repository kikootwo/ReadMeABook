/**
 * Component: Approval Card Book Block (dashboard "Requests Awaiting Approval")
 * Documentation: documentation/admin-features/request-approval.md
 */

'use client';

import React from 'react';
import { formatDistanceToNow } from 'date-fns';
import { InformationCircleIcon } from '@heroicons/react/24/outline';
import { usePreferences } from '@/contexts/PreferencesContext';
import { useExplicitMarkEnabled } from '@/lib/hooks/useExplicitMark';
import { AccessRequestPill, EbookPill, ExplicitPill } from '@/components/requests/EbookPill';
import { summarizeCredits } from '@/lib/utils/credits';
import { cn } from '@/lib/utils/cn';

export interface ApprovalCardBookRequest {
  type: 'audiobook' | 'ebook';
  createdAt: string;
  explicit?: boolean; // #542: a pill while the Explicit mark setting is on
  accessRequest?: boolean; // book already in the library: approval adds access, no download
  audiobook: {
    title: string;
    author: string;
    narrator?: string | null;
    year?: number | null;
    coverArtUrl: string | null;
    audibleAsin: string | null;
  };
  user: { plexUsername: string; avatarUrl: string | null };
}

interface ApprovalCardBookProps {
  request: ApprovalCardBookRequest;
  /** Opens the details window; the ⓘ shows only for a book with an ASIN */
  onShowDetails: () => void;
}

/** Cover, title row (pills, ⓘ), authors · year, narrators, then the requester (time under the name) level with the cover's bottom */
export function ApprovalCardBook({ request, onShowDetails }: ApprovalCardBookProps) {
  const { squareCovers } = usePreferences();
  const explicitMarkOn = useExplicitMarkEnabled(); // same rule as the requests table
  const { audiobook, user } = request;
  // With an ASIN the ⓘ window holds the full credits, so the lines may summarize and cut the names.
  // Without one, nothing else shows them: the stored strings show in full and wrap.
  const full = !audiobook.audibleAsin;
  const authors = summarizeCredits(audiobook.author);
  // An ebook request points at the audiobook's record: its narrator is not the ebook's
  const narrator = request.type === 'ebook' ? null : audiobook.narrator?.trim() || null;
  const narrators = summarizeCredits(narrator);
  const accessRequest = request.accessRequest === true && request.type !== 'ebook';

  return (
    <div className="flex gap-3">
      <div className="flex-shrink-0">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={audiobook.coverArtUrl || '/placeholder_cover.svg'}
          alt={audiobook.title}
          className={squareCovers ? 'w-[5.5rem] aspect-square rounded object-cover' : 'w-16 aspect-[2/3] rounded object-cover'}
          onError={(e) => { (e.target as HTMLImageElement).src = '/placeholder_cover.svg'; }}
        />
      </div>

      <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
        <div className="min-w-0">
          {/* The title gives way first; the pills and the ⓘ keep their size. Below sm the Access request pill takes its own row under the title */}
          <div className={cn('flex items-start gap-1.5 min-w-0', accessRequest && 'flex-wrap sm:flex-nowrap')}>
            <h3 title={audiobook.title} className={cn('flex-1 min-w-0 text-sm font-semibold text-gray-900 dark:text-gray-100', full ? 'break-words' : 'truncate')}>
              {audiobook.title}
            </h3>
            {request.type === 'ebook' && <EbookPill />}
            {explicitMarkOn && request.explicit && request.type !== 'ebook' && <ExplicitPill />}
            {accessRequest && <span className="order-last basis-full sm:order-none sm:basis-auto flex-shrink-0"><AccessRequestPill /></span>}
            {audiobook.audibleAsin && (
              // 28 px target; -my-1 keeps the 20 px title row, so cards with and without it line up
              <button
                type="button"
                onClick={onShowDetails}
                className="-my-1 -mr-1 flex-shrink-0 p-1 text-gray-400 hover:text-blue-500 dark:hover:text-blue-400 transition-colors rounded-full hover:bg-gray-100 dark:hover:bg-gray-700"
                title="View book details"
                aria-label="View book details"
              >
                <InformationCircleIcon className="w-5 h-5" />
              </button>
            )}
          </div>
          {full ? (
            <>
              <p data-testid="approval-authors" className="text-sm font-medium text-gray-700 dark:text-gray-200 break-words">
                {audiobook.author}{audiobook.year ? ` · ${audiobook.year}` : null}
              </p>
              {narrator && (
                <p data-testid="approval-narrators" className="text-sm text-gray-600 dark:text-gray-300 break-words">
                  Narrated by {narrator}
                </p>
              )}
            </>
          ) : (
            <>
              {/* The names give way first; " and N more" and the year stay */}
              <p data-testid="approval-authors" className="flex min-w-0 text-sm font-medium text-gray-700 dark:text-gray-200">
                <span className="truncate">{authors.names}</span>
                {authors.more && <span className="flex-shrink-0 whitespace-pre">{authors.more}</span>}
                {audiobook.year ? <span className="flex-shrink-0 whitespace-pre">{` · ${audiobook.year}`}</span> : null}
              </p>
              {narrator && (
                <p data-testid="approval-narrators" className="flex min-w-0 text-sm text-gray-600 dark:text-gray-300">
                  <span className="flex-shrink-0 whitespace-pre">Narrated by </span>
                  <span className="truncate">{narrators.names}</span>
                  {narrators.more && <span className="flex-shrink-0 whitespace-pre">{narrators.more}</span>}
                </p>
              )}
            </>
          )}
        </div>

        {/* The name shows whole: it wraps (a long unbroken one breaks); the time takes its own line under it */}
        <div data-testid="approval-requester" className="flex items-start gap-2 min-w-0 text-xs leading-5 text-gray-500 dark:text-gray-400">
          {user.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={user.avatarUrl} alt={user.plexUsername} className="w-5 h-5 rounded-full flex-shrink-0" />
          ) : (
            <div className="w-5 h-5 rounded-full bg-gray-300 dark:bg-gray-600 flex items-center justify-center flex-shrink-0">
              <svg className="w-3 h-3 text-gray-600 dark:text-gray-400" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                <path fillRule="evenodd" d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z" clipRule="evenodd" />
              </svg>
            </div>
          )}
          <span className="min-w-0 flex flex-col">
            <span data-testid="approval-requester-name" className="break-words">{user.plexUsername}</span>
            <span data-testid="approval-requested-at">{formatDistanceToNow(new Date(request.createdAt), { addSuffix: true })}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

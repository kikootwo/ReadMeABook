/**
 * Component: Request Card Header
 * Documentation: documentation/frontend/components.md
 */

'use client';

import React from 'react';
import { cn } from '@/lib/utils/cn';
import { summarizeCredits } from '@/lib/utils/credits';
import { seriesLine } from '@/lib/utils/series-part';
import { useIsTruncated } from '@/lib/hooks/useIsTruncated';

export interface RequestCardBook {
  title: string;
  author: string;
  narrator?: string | null;
  year?: number | null;
  series?: string | null;
  seriesPart?: string | null;
  description?: string | null;
}

interface RequestCardHeaderProps {
  book: RequestCardBook;
  /** Status and Ebook pills: their own row under the title below sm, top right from sm */
  badges: React.ReactNode;
  /** Release date or progress text, on its own line under the details */
  note?: React.ReactNode;
}

/** The details line: narrators, the year, the series with its part. Parts the book lacks are left out. */
export function bookDetailsLine(book: RequestCardBook, narrators: string | null): string {
  return [
    narrators ? `Narrated by ${narrators}` : null,
    book.year ? String(book.year) : null,
    seriesLine(book.series, book.seriesPart),
  ].filter(Boolean).join(' · ');
}

export function RequestCardHeader({ book, badges, note }: RequestCardHeaderProps) {
  const [expanded, setExpanded] = React.useState(false);
  const authorsRef = React.useRef<HTMLParagraphElement>(null);
  const detailsRef = React.useRef<HTMLParagraphElement>(null);
  const authorsCut = useIsTruncated(authorsRef);
  const detailsCut = useIsTruncated(detailsRef);
  const id = React.useId();

  const authors = summarizeCredits(book.author);
  const narrators = summarizeCredits(book.narrator);
  // Expanded: the stored credit strings as they are
  const authorsText = expanded ? book.author : authors.text || book.author;
  const details = bookDetailsLine(book, (expanded ? book.narrator?.trim() : narrators.text) || null);
  const description = book.description?.replace(/\s+/g, ' ').trim();
  // The chevron shows only when the lines leave something out ("and N more", or cut off)
  const showChevron = expanded || authors.hidden > 0 || narrators.hidden > 0 || authorsCut || detailsCut;
  const authorsId = `${id}-authors`;
  const detailsId = `${id}-details`;

  return (
    // Phones: one column, the pills on their own row under the title. From sm the pills share the
    // title's row (their column takes what they need) and everything under it spans both columns.
    // Three steps of emphasis under the title: authors, then narrators/year/series, then the description.
    <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
      <h3
        title={book.title}
        className="text-sm sm:text-base md:text-lg font-semibold text-gray-900 dark:text-gray-100 line-clamp-2"
      >
        {book.title}
      </h3>

      <div data-testid="request-card-badges" className="flex flex-wrap items-center gap-1.5 sm:justify-end sm:pt-0.5">
        {badges}
      </div>

      {/* The chevron follows the authors' text (a cut-off line fills the row and pushes it to the end) */}
      <div className="sm:col-span-2 flex items-start gap-1 min-w-0">
        <p
          ref={authorsRef}
          id={authorsId}
          data-testid="request-book-authors"
          className={cn(
            'min-w-0 text-xs sm:text-sm font-medium text-gray-700 dark:text-gray-200',
            expanded ? 'whitespace-normal break-words' : 'truncate'
          )}
        >
          By {authorsText}
        </p>
        {showChevron && (
          <button
            type="button"
            onClick={() => setExpanded((open) => !open)}
            aria-expanded={expanded}
            aria-controls={details ? `${authorsId} ${detailsId}` : authorsId}
            aria-label={expanded ? 'Hide full credits' : 'Show full credits'}
            className="flex-shrink-0 p-2 -my-1.5 -mr-1 rounded-md text-gray-400 hover:text-gray-600 hover:bg-gray-100/70 dark:text-gray-500 dark:hover:text-gray-300 dark:hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 transition-colors"
          >
            <svg
              className={cn('w-3 h-3 transition-transform duration-200 ease-out', expanded && 'rotate-90')}
              fill="currentColor"
              viewBox="0 0 20 20"
              aria-hidden="true"
            >
              <path fillRule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clipRule="evenodd" />
            </svg>
          </button>
        )}
      </div>

      {details && (
        <p
          ref={detailsRef}
          id={detailsId}
          data-testid="request-book-details"
          className={cn(
            'sm:col-span-2 text-xs sm:text-sm text-gray-600 dark:text-gray-300',
            expanded ? 'whitespace-normal break-words' : 'truncate sm:whitespace-normal'
          )}
        >
          {details}
        </p>
      )}

      {note && <div className="sm:col-span-2 flex items-center gap-2 flex-wrap">{note}</div>}

      {description && (
        // Phones skip it; 2 lines from sm, 3 from md when there is no note line. The details window has it all.
        <p
          data-testid="request-book-description"
          className={cn(
            'hidden sm:col-span-2 sm:line-clamp-2 text-sm text-gray-500 dark:text-gray-400',
            !note && 'md:line-clamp-3'
          )}
        >
          {description}
        </p>
      )}
    </div>
  );
}

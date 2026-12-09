/**
 * Component: Request Card Header
 * Documentation: documentation/frontend/components.md
 */

'use client';

import React from 'react';
import { cn } from '@/lib/utils/cn';
import { summarizeCredits, type CreditLine, type CreditSummary } from '@/lib/utils/credits';
import { seriesLine } from '@/lib/utils/series-part';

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

/**
 * The book a request card shows. An ebook request points at the audiobook's record, so its
 * narrator is left out. A card that follows another library edition (`libraryAsin`) shows that
 * copy's title, credits and cover, so the requested edition's year, series and summary are left out.
 */
export function requestCardBook(
  audiobook: RequestCardBook & { libraryAsin?: string | null },
  type: 'audiobook' | 'ebook'
): RequestCardBook {
  const followsLibrary = !!audiobook.libraryAsin;
  return {
    title: audiobook.title,
    author: audiobook.author,
    narrator: type === 'ebook' ? null : audiobook.narrator,
    year: followsLibrary ? null : audiobook.year,
    series: followsLibrary ? null : audiobook.series,
    seriesPart: followsLibrary ? null : audiobook.seriesPart,
    description: followsLibrary ? null : audiobook.description,
  };
}

/**
 * A summarized credit list: the names may be cut, " and N more" never is (it stays on one line).
 * `cut`: flex items in a one-line row (whitespace-pre keeps the leading space a flex item drops);
 * else inline text in a wrapping line (nowrap lets the space collapse at a line start).
 */
function Summary({ summary, cut }: { summary: CreditLine; cut: boolean }) {
  return (
    <>
      <span className={cut ? 'min-w-0 truncate' : undefined}>{summary.names}</span>
      {summary.more && <span className={cut ? 'flex-shrink-0 whitespace-pre' : 'whitespace-nowrap'}>{summary.more}</span>}
    </>
  );
}

/** Below sm the summary names one credit (`short`), from sm two; only one of the pair is displayed */
function Summaries({ summary, cut }: { summary: CreditSummary; cut: boolean }) {
  if (summary.hidden === 0) return <Summary summary={summary} cut={cut} />;
  return (
    <>
      <span data-testid="credits-short" className={cut ? 'flex min-w-0 sm:hidden' : 'sm:hidden'}>
        <Summary summary={summary.short} cut={cut} />
      </span>
      <span data-testid="credits-full" className={cut ? 'hidden min-w-0 sm:flex' : 'hidden sm:inline'}>
        <Summary summary={summary} cut={cut} />
      </span>
    </>
  );
}

/** A details piece: wraps inside itself only when it alone is longer than the line */
const Piece = ({ children }: { children: React.ReactNode }) => (
  <span data-testid="request-book-detail-piece" className="inline-block max-w-full">{children}</span>
);
/** Kept with the piece before it, so a line never starts with the dot; the space after is where the line breaks */
const SEP = '\u00a0·';

export function RequestCardHeader({ book, badges, note }: RequestCardHeaderProps) {
  const [expanded, setExpanded] = React.useState(false);
  const id = React.useId();

  const authors = summarizeCredits(book.author);
  const narrator = book.narrator?.trim() || null;
  const narrators = summarizeCredits(narrator);
  const tail = [book.year ? String(book.year) : null, seriesLine(book.series, book.seriesPart)].filter((p): p is string => !!p);
  const hasDetails = !!(narrator || tail.length);
  const description = book.description?.replace(/\s+/g, ' ').trim();
  // The chevron shows only when a summary leaves credits out; every other line wraps instead of being cut
  const showChevron = authors.hidden > 0 || narrators.hidden > 0;
  const authorsSummarized = !expanded && authors.hidden > 0;
  const authorsId = `${id}-authors`;
  const detailsId = `${id}-details`;

  return (
    // Phones: one column, the pills on their own row under the title. From sm the pills share the
    // title's row (their column takes what they need) and everything under it spans both columns.
    // Three steps of emphasis under the title: authors, then narrators/year/series, then the description.
    <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
      <h3
        title={book.title}
        className="text-sm sm:text-base md:text-lg font-semibold text-gray-900 dark:text-gray-100 line-clamp-3 sm:line-clamp-2"
      >
        {book.title}
      </h3>

      <div data-testid="request-card-badges" className="flex flex-wrap items-center gap-1.5 sm:justify-end sm:pt-0.5">
        {badges}
      </div>

      {/* The credits block (authors, details) with the chevron in its own column, pinned right */}
      <div className="sm:col-span-2 flex items-center gap-2 min-w-0">
        <div className="flex-1 min-w-0 flex flex-col gap-y-1">
          <p
            id={authorsId}
            data-testid="request-book-authors"
            className={cn(
              'min-w-0 text-xs sm:text-sm font-medium text-gray-700 dark:text-gray-200',
              authorsSummarized ? 'flex' : 'break-words'
            )}
          >
            {authorsSummarized ? (
              <>
                <span className="flex-shrink-0 whitespace-pre">By </span>
                <Summaries summary={authors} cut />
              </>
            ) : (
              <>By {expanded ? book.author : authors.text || book.author}</>
            )}
          </p>

          {hasDetails && (
            <p
              id={detailsId}
              data-testid="request-book-details"
              className="text-xs sm:text-sm text-gray-600 dark:text-gray-300 break-words"
            >
              {/* The narrators wrap as text; the year and the series are whole pieces. Each piece but the
                  last carries the dot, and the line breaks only at the space after it. */}
              {narrator && (
                <>
                  Narrated by {expanded ? narrator : <Summaries summary={narrators} cut={false} />}
                  {tail.length > 0 && `${SEP} `}
                </>
              )}
              {tail.map((piece, i) => (
                <React.Fragment key={i}>
                  <Piece>{i < tail.length - 1 ? `${piece}${SEP}` : piece}</Piece>
                  {i < tail.length - 1 && ' '}
                </React.Fragment>
              ))}
            </p>
          )}
        </div>

        {showChevron && (
          <button
            type="button"
            onClick={() => setExpanded((open) => !open)}
            aria-expanded={expanded}
            aria-controls={hasDetails ? `${authorsId} ${detailsId}` : authorsId}
            aria-label={expanded ? 'Hide full credits' : 'Show full credits'}
            // 40 px target below sm, 32 px from sm; the negative margins keep the block's size and leave
            // the focus ring room inside the card's edge
            className="self-center flex-shrink-0 p-3.5 -my-3.5 -mr-2 sm:p-2 sm:-my-2 sm:-mr-2 rounded-md text-gray-500 hover:text-gray-700 hover:bg-gray-100/70 dark:text-gray-400 dark:hover:text-gray-200 dark:hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 transition-colors"
          >
            <svg
              className={cn('w-3 h-3 sm:w-4 sm:h-4 transition-transform duration-200 ease-out', expanded && 'rotate-90')}
              fill="currentColor"
              viewBox="0 0 20 20"
              aria-hidden="true"
            >
              <path fillRule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clipRule="evenodd" />
            </svg>
          </button>
        )}
      </div>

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

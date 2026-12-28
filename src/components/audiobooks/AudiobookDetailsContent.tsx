/**
 * Component: Audiobook details and edition metadata
 * Documentation: documentation/frontend/components.md
 */

import Image from 'next/image';
import Link from 'next/link';
import { BookSummary } from '@/components/audiobooks/BookSummary';
import { RequestedEditionLine } from '@/components/audiobooks/RequestedEditionLine';
import { seriesLine } from '@/lib/utils/series-part';
import { libraryAccessRing } from './LibraryAccessButton';
import type { useAudiobookDetailsState } from './useAudiobookDetailsState';

export function AudiobookDetailsContent({ state }: { state: ReturnType<typeof useAudiobookDetailsState> }) {
  const {
    status, libraryAccess, isAvailable, hasReportedIssue, isLoading, error, audiobook, shown,
    squareCovers, coverError, setCoverError, onClose, asin, library, user, setShowReportIssue,
    summaryText, aiReason, handleCopyAsin, shownAsin, asinCopied, audibleBaseUrl, downloadAvailable,
    downloadRequestId, handleDownload, isDownloading, ebookStatus,
  } = state;
  const formatDuration = (minutes?: number) => {
    if (!minutes) return null;
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${hours}h ${mins}m`;
  };

  const formatDate = (dateString?: string) => {
    if (!dateString) return null;
    try {
      return new Date(dateString).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
      return dateString;
    }
  };

  // Status badge: no In Your Library while the caller has no access (libraryAccess set)
  const showStatusBadge = status.type !== 'none' && !(status.type === 'available' && libraryAccess);
  // Issue Reported badge: not while the caller has no access (libraryAccess set)
  const showIssueBadge = isAvailable && hasReportedIssue && !libraryAccess;

  const statusBadge = (
    <span className={`
      inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium
      ${status.type === 'available' ? 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400' : ''}
      ${status.type === 'downloaded' ? 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400' : ''}
      ${status.type === 'processing' ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400' : ''}
      ${status.type === 'pending' ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400' : ''}
      ${status.type === 'denied' ? 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400' : ''}
    `}>
      {status.type === 'available' && (
        <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
          <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
        </svg>
      )}
      {status.type === 'processing' && (
        <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      )}
      {status.label}
    </span>
  );

  const issueBadge = (
    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400">
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 21v-4m0 0V5a2 2 0 012-2h6.5l1 1H21l-3 6 3 6h-8.5l-1-1H5a2 2 0 00-2 2zm9-13.5V9" />
      </svg>
      Issue Reported
    </span>
  );

  return (
    <div className="flex-1 overflow-y-auto overscroll-contain flex flex-col">
      {/* Loading State */}
      {isLoading && (
        <div className="flex items-center justify-center min-h-[400px]">
          <div className="w-10 h-10 border-3 border-blue-600 border-t-transparent rounded-full animate-spin" />
        </div>
      )}

      {/* Error State */}
      {error && !isLoading && (
        <div className="p-8 text-center">
          <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
            <svg className="w-8 h-8 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <p className="text-gray-900 dark:text-gray-100 font-medium">Failed to load details</p>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Please try again later</p>
        </div>
      )}

      {/* Content */}
      {audiobook && shown && !isLoading && (
        <div className="px-4 pt-4 sm:px-6 sm:pt-6 lg:px-8 lg:pt-8 flex flex-col min-h-0 after:block after:shrink-0 after:h-4 sm:after:h-6 lg:after:h-8">
          {/* Hero Section - Cover + Title/Author */}
          <div className="flex flex-col sm:flex-row gap-5 sm:gap-6">
            {/* Cover Art */}
            <div className="flex-shrink-0 mx-auto sm:mx-0">
              <div className={`
                relative overflow-hidden rounded-2xl shadow-xl shadow-black/20 dark:shadow-black/40
                ${squareCovers ? 'w-40 sm:w-44 lg:w-52 aspect-square' : 'w-32 sm:w-40 lg:w-48 aspect-[2/3]'}
                ${status.type === 'available' ? libraryAccessRing(libraryAccess) : ''}
              `}>
                {shown.coverArtUrl && !coverError ? (
                  <Image
                    src={shown.coverArtUrl}
                    alt=""
                    fill
                    className="object-cover"
                    sizes="200px"
                    priority
                    onError={() => setCoverError(true)}
                  />
                ) : (
                  <Image
                    src="/placeholder_cover.svg"
                    alt=""
                    fill
                    className="object-cover"
                    sizes="200px"
                  />
                )}

                {/* Rating Badge */}
                {shown.rating != null && shown.rating > 0 && (
                  <div className="absolute top-2 left-2 flex items-center gap-1 px-2 py-1 rounded-lg bg-black/60 backdrop-blur-sm text-white text-xs font-medium">
                    <svg className="w-3.5 h-3.5 text-amber-400" viewBox="0 0 20 20" fill="currentColor">
                      <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                    </svg>
                    <span>{shown.rating.toFixed(1)}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Title & Author */}
            <div className="flex-1 text-center sm:text-left min-w-0">
              <h2 className="text-xl sm:text-2xl lg:text-3xl font-bold text-gray-900 dark:text-gray-100 leading-tight">
                {shown.title}
              </h2>
              <p className="mt-2 text-base sm:text-lg text-gray-600 dark:text-gray-300">
                {shown.authorAsin ? (
                  <Link
                    href={`/authors/${shown.authorAsin}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClose();
                    }}
                    className="hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
                  >
                    {shown.author}
                  </Link>
                ) : (
                  shown.author
                )}
              </p>
              {shown.narrator && (
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  Narrated by {shown.narrator}
                </p>
              )}
              {shown.series && (
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  {shown.seriesAsin ? (
                    <Link
                      href={`/series/${shown.seriesAsin}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClose();
                      }}
                      className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors"
                    >
                      {seriesLine(shown.series, shown.seriesPart)}
                    </Link>
                  ) : (
                    <span>{seriesLine(shown.series, shown.seriesPart)}</span>
                  )}
                </p>
              )}
              <RequestedEditionLine requested={audiobook} requestedAsin={asin} libraryAsin={library.libraryAsin} libraryShown={!!library.libraryBook} />

              {/* Status and Issue Reported badges: both → one wrapping row with the house badge gap (#662); one alone keeps its own block */}
              {showStatusBadge && showIssueBadge ? (
                <div data-testid="details-badges" className="mt-4 flex flex-wrap items-center justify-center sm:justify-start gap-2">
                  {statusBadge}
                  {issueBadge}
                </div>
              ) : (
                <>
                  {showStatusBadge && <div className="mt-4 inline-flex">{statusBadge}</div>}
                  {showIssueBadge && <div className="mt-2 inline-flex">{issueBadge}</div>}
                </>
              )}

              {/* Report Issue Button - inline with metadata, not in action bar; not while the caller has no access */}
              {isAvailable && !libraryAccess && !hasReportedIssue && user && (
                <div className="mt-2 inline-flex">
                  <button
                    onClick={() => setShowReportIssue(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 21v-4m0 0V5a2 2 0 012-2h6.5l1 1H21l-3 6 3 6h-8.5l-1-1H5a2 2 0 00-2 2zm9-13.5V9" />
                    </svg>
                    Report Issue
                  </button>
                </div>
              )}

              {/* Quick Metadata */}
              <div className="mt-4 flex flex-wrap items-center justify-center sm:justify-start gap-3 text-sm text-gray-500 dark:text-gray-400">
                {shown.durationMinutes != null && shown.durationMinutes > 0 && (
                  <span className="flex items-center gap-1">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    {formatDuration(shown.durationMinutes)}
                  </span>
                )}
                {shown.releaseDate && (
                  <span>{formatDate(shown.releaseDate)}</span>
                )}
              </div>
            </div>
          </div>

          {/* Genres */}
          {shown.genres && shown.genres.length > 0 && (
            <div className="mt-6 flex flex-wrap gap-2">
              {shown.genres.map((genre: string) => (
                <span
                  key={genre}
                  className="px-3 py-1 bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 text-sm rounded-full"
                >
                  {genre}
                </span>
              ))}
            </div>
          )}

          {/* Summary: own capped scroll box (direct flex items of this column) */}
          {summaryText && <BookSummary text={summaryText} />}

          {/* AI Recommendation Reasoning */}
          {aiReason && (
            <div className="mt-6 pt-6 border-t border-gray-200 dark:border-gray-700/50">
              <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-3">
                Why This Was Recommended
              </h3>
              <div className="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-xl">
                <p className="text-sm text-blue-700 dark:text-blue-300 leading-relaxed">
                  {aiReason}
                </p>
              </div>
            </div>
          )}

          {/* Details Grid */}
          <div className="mt-6 pt-6 border-t border-gray-200 dark:border-gray-700/50">
            <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-3">
              Details
            </h3>
            <div className="grid grid-cols-2 gap-4 text-sm">
              {/* ASIN */}
              <div>
                <p className="text-gray-500 dark:text-gray-400">ASIN</p>
                <button
                  onClick={handleCopyAsin}
                  className="flex items-center gap-1.5 font-mono text-gray-900 dark:text-gray-100 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                >
                  {shownAsin}
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    {asinCopied ? (
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    ) : (
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                    )}
                  </svg>
                </button>
              </div>

              {/* Audible Link */}
              <div>
                <p className="text-gray-500 dark:text-gray-400">Source</p>
                <a
                  href={`${audibleBaseUrl}/pd/${shownAsin}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-orange-600 dark:text-orange-400 hover:underline"
                >
                  Audible
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                  </svg>
                </a>
              </div>

              {/* Language */}
              {shown.language && (
                <div>
                  <p className="text-gray-500 dark:text-gray-400">Language</p>
                  <p className="text-gray-900 dark:text-gray-100 capitalize">{shown.language}</p>
                </div>
              )}

              {/* Format */}
              {shown.formatType && (
                <div>
                  <p className="text-gray-500 dark:text-gray-400">Format</p>
                  <p className="text-gray-900 dark:text-gray-100 capitalize">{shown.formatType}</p>
                </div>
              )}

              {/* Publisher */}
              {shown.publisherName && (
                <div>
                  <p className="text-gray-500 dark:text-gray-400">Publisher</p>
                  <p className="text-gray-900 dark:text-gray-100">{shown.publisherName}</p>
                </div>
              )}

              {/* Download Link - subtle utility, visible from any context but to a caller with no access yet */}
              {isAvailable && !libraryAccess && downloadAvailable && downloadRequestId && user?.permissions?.download !== false && (
                <div>
                  <p className="text-gray-500 dark:text-gray-400">Download</p>
                  <button
                    onClick={handleDownload}
                    disabled={isDownloading}
                    className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
                    aria-label={isDownloading ? 'Preparing download...' : 'Download audiobook files'}
                  >
                    {isDownloading ? (
                      <>
                        <svg className="w-3.5 h-3.5 animate-spin flex-shrink-0" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                        <span>Preparing...</span>
                      </>
                    ) : (
                      <>
                        <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                        <span>Download files</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Ebook Status */}
          {ebookStatus?.hasActiveEbookRequest && (
            <div className="mt-4 p-3 rounded-xl bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800/50">
              <div className="flex items-center gap-2 text-orange-700 dark:text-orange-400 text-sm">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
                </svg>
                <span>
                  Ebook: {ebookStatus.existingEbookStatus === 'awaiting_approval'
                    ? 'Pending Approval'
                    : ebookStatus.existingEbookStatus === 'available' || ebookStatus.existingEbookStatus === 'downloaded'
                      ? 'Available'
                      : 'In Progress'}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

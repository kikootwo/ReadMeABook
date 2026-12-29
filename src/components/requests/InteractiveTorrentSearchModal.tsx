/**
 * Component: Interactive Torrent Search Modal
 * Documentation: documentation/phase3/prowlarr.md
 *
 * Supports two search modes:
 * - audiobook: Search for audiobook torrents/NZBs (default)
 * - ebook: Search for ebooks from Anna's Archive + indexers
 */

'use client';

import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { SearchFailureNotice } from './SearchFailureNotice';
import { TorrentResultRow, formatSize } from './TorrentResultRow';
import { useInteractiveTorrentSearch, type InteractiveTorrentSearchModalProps } from './useInteractiveTorrentSearch';

// Skeleton widths for loading state (deterministic to avoid hydration mismatch)
const skeletonRows = [
  { title: '72%', meta: '48%' },
  { title: '85%', meta: '58%' },
  { title: '64%', meta: '42%' },
  { title: '78%', meta: '52%' },
  { title: '68%', meta: '45%' },
];

// The portal needs document.body. Only mount search state for the current open book,
// so a late result (including language hints) cannot appear on the next request.
const subscribe = () => () => {};
export function InteractiveTorrentSearchModal(props: InteractiveTorrentSearchModalProps) {
  const client = useSyncExternalStore(subscribe, () => true, () => false);
  if (!client || !props.isOpen) return null;
  const key = JSON.stringify([props.requestId, props.asin, props.searchMode, props.audiobook.title,
    props.audiobook.author, props.customSearchTerms]);
  return <OpenSearch key={key} {...props} />;
}

function OpenSearch(props: InteractiveTorrentSearchModalProps) {
  const { audiobook } = props;
  const {
    handleClose, modalTitle, searchTitle, setSearchTitle, handleSearchKeyDown, isSearching,
    performSearch, error, searchFailures, results, allSearchesFailed, noResultsText, isEbookMode,
    expandedGuids, setExpandedGuids, isDownloading, handleDownloadClick, resultCountText,
    confirmTorrent, setConfirmTorrent, confirmModalTitle, handleConfirmDownload, blockedReasonFor,
  } = useInteractiveTorrentSearch(props);

  const modalContent = (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
      style={{ height: '100dvh' }}
      onClick={handleClose}
    >
      <div
        className="relative w-full sm:max-w-2xl lg:max-w-3xl bg-white dark:bg-gray-900 sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-in slide-in-from-bottom-4 sm:slide-in-from-bottom-0 sm:zoom-in-95 duration-300"
        style={{
          maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px) - 1rem)',
          paddingTop: 'env(safe-area-inset-top, 0px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 bg-white/80 dark:bg-gray-900/80 backdrop-blur-md border-b border-gray-200/50 dark:border-gray-700/50">
          <h2 className="text-[17px] font-semibold text-gray-900 dark:text-white">{modalTitle}</h2>
          <button
            onClick={handleClose}
            className="p-1.5 -mr-1.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            aria-label="Close"
          >
            <svg className="w-5 h-5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto overscroll-contain">
          <div className="p-4 sm:p-5 space-y-4">

            {/* Search Bar */}
            <div>
              <div className="flex items-center gap-2.5 bg-gray-100/80 dark:bg-white/[0.06] rounded-xl px-3.5 py-2.5 border border-transparent focus-within:border-blue-500/40 focus-within:bg-white dark:focus-within:bg-white/[0.08] focus-within:shadow-sm focus-within:shadow-blue-500/10 transition-all duration-200">
                <svg className="w-[18px] h-[18px] text-gray-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input
                  type="text"
                  value={searchTitle}
                  onChange={(e) => setSearchTitle(e.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder="Search title..."
                  disabled={isSearching}
                  className="flex-1 bg-transparent outline-none text-[15px] text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 disabled:opacity-50 min-w-0"
                />
                {isSearching ? (
                  <div className="flex-shrink-0 w-5 h-5 border-2 border-gray-300 dark:border-gray-600 border-t-blue-500 rounded-full animate-spin" />
                ) : (
                  <button
                    onClick={performSearch}
                    disabled={!searchTitle.trim()}
                    className="flex-shrink-0 px-3 py-1 text-[13px] font-semibold text-white bg-blue-600 hover:bg-blue-700 active:scale-[0.97] rounded-lg transition-all disabled:opacity-30 disabled:pointer-events-none"
                  >
                    Search
                  </button>
                )}
              </div>
              <p className="text-xs text-gray-400 dark:text-gray-500 mt-1.5 ml-1 truncate">
                by {audiobook.author}
              </p>
            </div>

            {/* Error */}
            {error && (
              <div className="flex items-start gap-2.5 px-3.5 py-3 bg-red-50/80 dark:bg-red-500/10 rounded-xl border border-red-200/60 dark:border-red-500/20">
                <svg className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <p className="text-sm text-red-600 dark:text-red-400 leading-snug">{error}</p>
              </div>
            )}

            {/* Loading Skeleton */}
            {isSearching && (
              <div className="space-y-0.5">
                {skeletonRows.map((widths, i) => (
                  <div key={i} className="flex items-center gap-3 px-3 py-3.5 rounded-xl animate-pulse">
                    <div className="w-11 h-11 rounded-xl bg-gray-200/80 dark:bg-gray-700/50 flex-shrink-0" />
                    <div className="flex-1 min-w-0 space-y-2">
                      <div className="h-3.5 rounded-lg bg-gray-200/80 dark:bg-gray-700/50" style={{ width: widths.title }} />
                      <div className="h-3 rounded-lg bg-gray-100 dark:bg-gray-800/60" style={{ width: widths.meta }} />
                    </div>
                    <div className="w-14 h-[30px] rounded-full bg-gray-200/80 dark:bg-gray-700/50 flex-shrink-0" />
                  </div>
                ))}
              </div>
            )}

            {/* Indexer search failures: above the results or the empty state; in its place when every search failed */}
            {!isSearching && searchFailures && (
              <SearchFailureNotice failures={searchFailures} onRetry={results.length === 0 && allSearchesFailed ? performSearch : undefined} />
            )}

            {/* Empty State */}
            {!isSearching && results.length === 0 && !error && !allSearchesFailed && (
              <div className="flex flex-col items-center justify-center py-14">
                <div className="w-14 h-14 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center mb-3">
                  <svg className="w-7 h-7 text-gray-300 dark:text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                </div>
                <p className="text-[15px] font-medium text-gray-500 dark:text-gray-400">{noResultsText}</p>
                <p className="text-sm text-gray-400 dark:text-gray-500 mt-1">Try adjusting your search terms</p>
                <button
                  onClick={performSearch}
                  className="mt-4 text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors"
                >
                  Search Again
                </button>
              </div>
            )}

            {/* Results List */}
            {!isSearching && results.length > 0 && (
              <div className="space-y-0.5">
                {results.map((result) => (
                  <TorrentResultRow
                    key={result.guid}
                    result={result}
                    isEbookMode={isEbookMode}
                    isExpanded={expandedGuids.has(result.guid)}
                    isDownloading={isDownloading}
                    blockedReason={blockedReasonFor(result)}
                    onToggleExpand={() => {
                      setExpandedGuids((prev) => {
                        const next = new Set(prev);
                        if (next.has(result.guid)) next.delete(result.guid);
                        else next.add(result.guid);
                        return next;
                      });
                    }}
                    onDownload={() => handleDownloadClick(result)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Sticky Footer */}
        {!isSearching && results.length > 0 && (
          <div className="flex items-center justify-between px-5 py-3 bg-white/80 dark:bg-gray-900/80 backdrop-blur-md border-t border-gray-200/50 dark:border-gray-700/50">
            <p className="text-xs text-gray-400 dark:text-gray-500">
              {resultCountText(results.length)}
            </p>
            <button
              onClick={performSearch}
              disabled={isSearching}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors disabled:opacity-40"
            >
              Refresh
            </button>
          </div>
        )}

        {/* Inline Confirmation Overlay */}
        {confirmTorrent && (
          <div
            className="absolute inset-0 z-30 flex items-center justify-center bg-black/40 dark:bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
            onClick={() => !isDownloading && setConfirmTorrent(null)}
          >
            <div
              className="mx-5 w-full max-w-sm bg-white dark:bg-gray-800 rounded-2xl shadow-2xl shadow-black/20 overflow-hidden animate-in zoom-in-95 duration-200"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Confirm Header */}
              <div className="px-5 pt-5 pb-4">
                <div className="flex items-center gap-3 mb-3">
                  <div className="w-10 h-10 rounded-xl bg-blue-500/10 dark:bg-blue-400/15 flex items-center justify-center flex-shrink-0">
                    <svg className="w-5 h-5 text-blue-600 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                    </svg>
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-[15px] font-semibold text-gray-900 dark:text-white">
                      {confirmModalTitle}
                    </h3>
                    <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
                      This will start the download
                    </p>
                  </div>
                </div>

                {/* Selected Item Preview */}
                <div className="bg-gray-50 dark:bg-white/[0.04] rounded-xl px-3.5 py-3 border border-gray-100 dark:border-gray-700/50">
                  <p className="text-sm font-medium text-gray-900 dark:text-white leading-snug line-clamp-2">
                    {confirmTorrent.title}
                  </p>
                  <div className="flex items-center gap-1.5 mt-1.5 text-xs text-gray-500 dark:text-gray-400 flex-wrap">
                    <span>{confirmTorrent.indexer}</span>
                    {confirmTorrent.size > 0 && (
                      <>
                        <span className="text-gray-300 dark:text-gray-600">&middot;</span>
                        <span>{formatSize(confirmTorrent.size)}</span>
                      </>
                    )}
                    {confirmTorrent.format && (
                      <>
                        <span className="text-gray-300 dark:text-gray-600">&middot;</span>
                        <span className="uppercase font-medium">{confirmTorrent.format}</span>
                      </>
                    )}
                    {confirmTorrent.protocol === 'usenet' ? (
                      <>
                        <span className="text-gray-300 dark:text-gray-600">&middot;</span>
                        <span className="text-sky-600 dark:text-sky-400">NZB</span>
                      </>
                    ) : confirmTorrent.seeders !== undefined && (
                      <>
                        <span className="text-gray-300 dark:text-gray-600">&middot;</span>
                        <span className="text-emerald-600 dark:text-emerald-400">{confirmTorrent.seeders} seeds</span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Confirm Actions */}
              <div className="flex border-t border-gray-200/80 dark:border-gray-700/50">
                <button
                  onClick={() => setConfirmTorrent(null)}
                  disabled={isDownloading}
                  className="flex-1 px-4 py-3 text-[15px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/[0.03] transition-colors disabled:opacity-40 border-r border-gray-200/80 dark:border-gray-700/50"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmDownload}
                  disabled={isDownloading}
                  className="flex-1 px-4 py-3 text-[15px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-500/10 transition-colors disabled:opacity-60"
                >
                  {isDownloading ? (
                    <span className="flex items-center justify-center gap-2">
                      <div className="w-4 h-4 border-2 border-blue-300 dark:border-blue-600 border-t-blue-600 dark:border-t-blue-400 rounded-full animate-spin" />
                      Downloading...
                    </span>
                  ) : (
                    'Download'
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}

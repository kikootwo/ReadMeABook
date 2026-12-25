/**
 * Component: Series Pack Download Modal
 * Documentation: documentation/features/series-pack-download.md
 */

'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { SeriesDetail } from '@/lib/hooks/useSeries';
import { Audiobook } from '@/lib/hooks/useAudiobooks';
import { authenticatedFetcher, fetchWithAuth } from '@/lib/utils/api';
import { sortSeriesBooks } from '@/lib/utils/series-part';
import { isSeriesBookBlocked, SeriesPackBookStep } from './series-pack/SeriesPackBookStep';
import {
  getSeriesPackKey,
  RankedSeriesPackResult,
  SeriesPackSearchStep,
} from './series-pack/SeriesPackSearchStep';

const MAX_AUTO_LOAD_BOOKS = 50;

interface SeriesPackModalProps {
  series: SeriesDetail;
  hasMorePages: boolean;
  loadedPages?: number;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (result: { seriesDownloadId: string; status: string; createdRequestIds: string[]; message: string }) => void;
}

function parseNumericPart(part?: string | null): number | null {
  if (!part) return null;
  const m = part.match(/\d+(?:[.,]\d+)?/);
  return m ? Number.parseFloat(m[0].replace(',', '.')) : null;
}

export function SeriesPackModal(props: SeriesPackModalProps) {
  if (!props.isOpen) return null;
  return <SeriesPackModalContent key={props.series.asin} {...props} />;
}

function SeriesPackModalContent({
  series,
  hasMorePages,
  loadedPages = 1,
  onClose,
  onSuccess,
}: SeriesPackModalProps) {
  const initialSortedBooks = useMemo(() => sortSeriesBooks(series.books), [series.books]);
  const initialMountRef = useRef({ books: initialSortedBooks, hasMorePages, loadedPages });

  const [step, setStep] = useState<'books' | 'search'>('books');
  const [books, setBooks] = useState<Audiobook[]>(() => initialSortedBooks);
  const [loadingPages, setLoadingPages] = useState(() => hasMorePages && initialSortedBooks.length < MAX_AUTO_LOAD_BOOKS);
  const [selectedAsins, setSelectedAsins] = useState<Set<string>>(
    () => new Set(initialSortedBooks.filter((b) => !isSeriesBookBlocked(b)).map((b) => b.asin))
  );
  const [fallbackToSingle, setFallbackToSingle] = useState(true);

  const primaryAuthor = useMemo(() => books.find((b) => b.author)?.author || '', [books]);
  const [searchQuery, setSearchQuery] = useState(() => {
    const author = initialSortedBooks.find((b) => b.author)?.author || '';
    return author ? `${series.title} ${author}` : series.title;
  });
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<RankedSeriesPackResult[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  const [submittingGuid, setSubmittingGuid] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    const { books: seedBooks, hasMorePages: seedHasMore, loadedPages: seedLoadedPages } = initialMountRef.current;
    if (!seedHasMore || seedBooks.length >= MAX_AUTO_LOAD_BOOKS) return;

    let cancelled = false;

    const loadRemainingPages = async () => {
      const accumulated = [...seedBooks];
      const seen = new Set(accumulated.map((b) => b.asin));
      const newlyAdded: Audiobook[] = [];
      let page = Math.max(2, seedLoadedPages + 1);
      let more = true;

      while (!cancelled && more && accumulated.length < MAX_AUTO_LOAD_BOOKS) {
        try {
          const resp = await authenticatedFetcher(`/api/series/${series.asin}?page=${page}`);
          const pageBooks: Audiobook[] = resp?.series?.books || [];
          for (const b of pageBooks) {
            if (!seen.has(b.asin) && accumulated.length < MAX_AUTO_LOAD_BOOKS) {
              seen.add(b.asin);
              accumulated.push(b);
              newlyAdded.push(b);
            }
          }
          more = !!resp?.hasMore && pageBooks.length > 0;
          page++;
        } catch {
          more = false;
        }
      }

      if (cancelled) return;
      const sorted = sortSeriesBooks(accumulated);
      setBooks(sorted);
      setLoadingPages(false);

      if (newlyAdded.length > 0) {
        setSelectedAsins((prev) => {
          const next = new Set(prev);
          for (const b of newlyAdded) {
            if (!isSeriesBookBlocked(b)) next.add(b.asin);
          }
          return next;
        });
      }
    };

    void loadRemainingPages();
    return () => {
      cancelled = true;
    };
  }, [series.asin]);

  const toggleAsin = (asin: string) => {
    setSelectedAsins((prev) => {
      const next = new Set(prev);
      if (next.has(asin)) next.delete(asin);
      else next.add(asin);
      return next;
    });
  };

  const handleSelectAll = () =>
    setSelectedAsins(new Set(books.filter((b) => !isSeriesBookBlocked(b)).map((b) => b.asin)));

  const handleSelectNumberedOnly = () =>
    setSelectedAsins(new Set(books.filter((b) => !isSeriesBookBlocked(b) && b.seriesPart).map((b) => b.asin)));

  const handleClearSelection = () => setSelectedAsins(new Set());

  const selectedBooksList = useMemo(
    () => books.filter((b) => selectedAsins.has(b.asin)),
    [books, selectedAsins]
  );

  const runPackSearch = useCallback(async (overrideQuery?: string) => {
    setSearching(true);
    setSearchError(null);
    setHasSearched(true);
    try {
      const requestedParts = selectedBooksList
        .map((b) => parseNumericPart(b.seriesPart))
        .filter((n): n is number => n !== null);
      const totalDurationMinutes = selectedBooksList.reduce(
        (sum, b) => sum + (b.durationMinutes || 0),
        0
      );

      const res = await fetchWithAuth(`/api/series/${encodeURIComponent(series.asin)}/search-packs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesTitle: series.title,
          author: primaryAuthor,
          customQuery: overrideQuery?.trim() || undefined,
          bookCount: selectedBooksList.length,
          totalDurationMinutes: totalDurationMinutes > 0 ? totalDurationMinutes : undefined,
          requestedParts: requestedParts.length > 0 ? requestedParts : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSearchError(data?.message || 'Failed to search for series packs');
        setResults([]);
      } else {
        setResults(data.results || []);
        if (data.searchFailures) {
          const { failed, total, errors } = data.searchFailures;
          const detail = Array.isArray(errors) && errors.length > 0 ? `: ${errors[0]}` : '';
          setSearchError(`Indexer search error (${failed}/${total} failed)${detail}`);
        }
      }
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Network error searching for packs');
      setResults([]);
    } finally {
      setSearching(false);
    }
  }, [series.asin, series.title, primaryAuthor, selectedBooksList]);

  const handleDownloadPack = async (pack: RankedSeriesPackResult) => {
    setSubmittingGuid(getSeriesPackKey(pack));
    setSubmitError(null);
    try {
      const res = await fetchWithAuth(`/api/series/${encodeURIComponent(series.asin)}/download-pack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesTitle: series.title,
          author: primaryAuthor,
          fallbackToSingle,
          selectedBooks: selectedBooksList.map((b) => ({
            asin: b.asin,
            title: b.title,
            author: b.author || primaryAuthor || 'Unknown Author',
            narrator: b.narrator ?? null,
            coverArtUrl: b.coverArtUrl ?? null,
            seriesPart: b.seriesPart ?? null,
            durationMinutes: b.durationMinutes ?? null,
            releaseDate: b.releaseDate ?? null,
          })),
          allSeriesBooks: books.map((b) => ({
            asin: b.asin,
            title: b.title,
            author: b.author ?? null,
            seriesPart: b.seriesPart ?? null,
            durationMinutes: b.durationMinutes ?? null,
          })),
          torrent: {
            indexer: pack.indexer,
            indexerId: pack.indexerId,
            title: pack.title,
            size: pack.size,
            seeders: pack.seeders,
            leechers: pack.leechers,
            publishDate: pack.publishDate,
            downloadUrl: pack.downloadUrl,
            infoUrl: pack.infoUrl,
            infoHash: pack.infoHash,
            guid: pack.guid,
            format: pack.format,
            bitrate: pack.bitrate,
            hasChapters: pack.hasChapters,
            flags: pack.flags,
            protocol: pack.protocol,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSubmitError(data?.message || 'Failed to start series pack download');
      } else {
        setSubmitSuccess(data.message || 'Series pack download started!');
        onSuccess?.(data);
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Network error starting series pack');
    } finally {
      setSubmittingGuid(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Download Series Pack: ${series.title}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-700 w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100 truncate">
              Download Series Pack — {series.title}
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {step === 'books'
                ? 'Step 1 of 2: Choose which missing books to import from the pack'
                : `Step 2 of 2: Pick a pack release (${selectedBooksList.length} book${selectedBooksList.length !== 1 ? 's' : ''} selected)`}
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
            aria-label="Close"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {submitSuccess ? (
            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 p-6 text-center space-y-3">
              <p className="text-base font-semibold text-emerald-800 dark:text-emerald-200">
                {submitSuccess}
              </p>
              <p className="text-sm text-emerald-700 dark:text-emerald-300">
                RMAB will download the pack once, split out each matched book, and organize them into your library.
              </p>
              <button
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700"
              >
                Done
              </button>
            </div>
          ) : step === 'books' ? (
            <SeriesPackBookStep
              books={books}
              selectedAsins={selectedAsins}
              loadingPages={loadingPages}
              maxAutoLoad={MAX_AUTO_LOAD_BOOKS}
              fallbackToSingle={fallbackToSingle}
              onToggleAsin={toggleAsin}
              onSelectAll={handleSelectAll}
              onSelectNumberedOnly={handleSelectNumberedOnly}
              onClearSelection={handleClearSelection}
              onFallbackChange={setFallbackToSingle}
            />
          ) : (
            <SeriesPackSearchStep
              searchQuery={searchQuery}
              searching={searching}
              hasSearched={hasSearched}
              searchError={searchError}
              submitError={submitError}
              submittingGuid={submittingGuid}
              results={results}
              onQueryChange={setSearchQuery}
              onSearchSubmit={() => void runPackSearch(searchQuery)}
              onDownloadPack={(pack) => void handleDownloadPack(pack)}
            />
          )}
        </div>

        {!submitSuccess && (
          <div className="px-6 py-3.5 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between gap-3">
            {step === 'search' ? (
              <button
                onClick={() => setStep('books')}
                className="px-3.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800"
              >
                Back to Book Selection
              </button>
            ) : (
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {selectedBooksList.length} of {books.length} title{books.length !== 1 ? 's' : ''} selected
                {!loadingPages && series.bookCount > books.length && (
                  <> · Audible&apos;s {series.bookCount} includes duplicate/box-set editions</>
                )}
              </span>
            )}

            <div className="flex items-center gap-2">
              <button
                onClick={onClose}
                className="px-3.5 py-2 rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
              >
                Cancel
              </button>
              {step === 'books' && (
                <button
                  onClick={() => {
                    setStep('search');
                    void runPackSearch();
                  }}
                  disabled={selectedBooksList.length === 0 || loadingPages}
                  className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50"
                >
                  Search for Packs →
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

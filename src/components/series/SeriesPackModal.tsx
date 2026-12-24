/**
 * Component: Series Pack Download Modal
 *
 * 2-step interactive modal on /series/[asin]:
 *   Step 1: Auto-loads remaining series pages (up to 50 books), shows book checklist
 *           (pre-checking missing books, disabling In Library / Requested books) +
 *           fallbackToSingle toggle.
 *   Step 2: Searches indexers via POST /api/series/[asin]/search-packs, displays
 *           pack-ranked results with detected range badges & size notes, and submits
 *           the chosen pack to POST /api/series/[asin]/download-pack.
 */

'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { SeriesDetail } from '@/lib/hooks/useSeries';
import { Audiobook } from '@/lib/hooks/useAudiobooks';
import { authenticatedFetcher, fetchWithAuth } from '@/lib/utils/api';

const MAX_AUTO_LOAD_BOOKS = 50;

interface RankedSeriesPackResult {
  indexer: string;
  indexerId?: number;
  title: string;
  size: number;
  seeders?: number;
  leechers?: number;
  publishDate?: string;
  downloadUrl: string;
  infoUrl?: string;
  infoHash?: string;
  guid: string;
  format?: 'M4B' | 'M4A' | 'MP3' | 'FLAC' | 'OTHER';
  bitrate?: string;
  hasChapters?: boolean;
  flags?: string[];
  protocol?: string;
  score: number;
  finalScore: number;
  detectedRange?: { start: number; end: number };
  isLikelyPack: boolean;
  estimatedCoverageNote: string;
  breakdown?: { notes?: string[] };
}

interface SeriesPackModalProps {
  series: SeriesDetail;
  hasMorePages: boolean;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (result: { seriesDownloadId: string; status: string; createdRequestIds: string[]; message: string }) => void;
}

function isBookBlocked(book: Audiobook): 'in_library' | 'requested' | null {
  if (book.isAvailable || book.requestStatus === 'available' || book.requestStatus === 'completed') {
    return 'in_library';
  }
  if (
    book.requestStatus &&
    ['pending', 'awaiting_approval', 'searching', 'downloading', 'processing', 'downloaded', 'awaiting_search', 'awaiting_import'].includes(book.requestStatus)
  ) {
    return 'requested';
  }
  return null;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return 'Unknown';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function parseNumericPart(part?: string | null): number | null {
  if (!part) return null;
  const m = part.match(/\d+(?:\.\d+)?/);
  return m ? Number.parseFloat(m[0]) : null;
}

export function SeriesPackModal({
  series,
  hasMorePages,
  isOpen,
  onClose,
  onSuccess,
}: SeriesPackModalProps) {
  const [step, setStep] = useState<'books' | 'search'>('books');
  const [books, setBooks] = useState<Audiobook[]>(series.books);
  const [loadingPages, setLoadingPages] = useState(false);
  const [selectedAsins, setSelectedAsins] = useState<Set<string>>(new Set());
  const [fallbackToSingle, setFallbackToSingle] = useState(true);

  // Step 2: search state
  const primaryAuthor = useMemo(() => books.find((b) => b.author)?.author || '', [books]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<RankedSeriesPackResult[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  // Submission state
  const [submittingGuid, setSubmittingGuid] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

  // Auto-load remaining pages up to MAX_AUTO_LOAD_BOOKS when modal opens
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    setStep('books');
    setSearchError(null);
    setSubmitError(null);
    setSubmitSuccess(null);
    setHasSearched(false);
    setResults([]);

    const initialize = async () => {
      let accumulated = [...series.books];
      const seen = new Set(accumulated.map((b) => b.asin));

      if (hasMorePages && accumulated.length < MAX_AUTO_LOAD_BOOKS) {
        setLoadingPages(true);
        let page = Math.max(2, Math.ceil(accumulated.length / 20) + 1);
        let more = true;

        while (!cancelled && more && accumulated.length < MAX_AUTO_LOAD_BOOKS) {
          try {
            const resp = await authenticatedFetcher(`/api/series/${series.asin}?page=${page}`);
            const pageBooks: Audiobook[] = resp?.series?.books || [];
            for (const b of pageBooks) {
              if (!seen.has(b.asin) && accumulated.length < MAX_AUTO_LOAD_BOOKS) {
                seen.add(b.asin);
                accumulated.push(b);
              }
            }
            more = !!resp?.hasMore && pageBooks.length > 0;
            page++;
          } catch {
            more = false;
          }
        }
        if (!cancelled) setLoadingPages(false);
      }

      if (cancelled) return;
      setBooks(accumulated);

      // Pre-select all missing books
      const initialSelected = new Set<string>();
      for (const b of accumulated) {
        if (!isBookBlocked(b)) {
          initialSelected.add(b.asin);
        }
      }
      setSelectedAsins(initialSelected);

      const author = accumulated.find((b) => b.author)?.author || '';
      setSearchQuery(author ? `${series.title} ${author}` : series.title);
    };

    void initialize();

    return () => {
      cancelled = true;
    };
  }, [isOpen, series.asin, series.title, series.books, hasMorePages]);

  const toggleAsin = (asin: string) => {
    setSelectedAsins((prev) => {
      const next = new Set(prev);
      if (next.has(asin)) next.delete(asin);
      else next.add(asin);
      return next;
    });
  };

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
      }
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Network error searching for packs');
      setResults([]);
    } finally {
      setSearching(false);
    }
  }, [series.asin, series.title, primaryAuthor, selectedBooksList]);

  const handleGoToSearch = () => {
    setStep('search');
    void runPackSearch();
  };

  const handleDownloadPack = async (pack: RankedSeriesPackResult) => {
    setSubmittingGuid(pack.guid || pack.downloadUrl);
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

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Download Series Pack: ${series.title}`}
    >
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-700 w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden">
        {/* Header */}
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

        {/* Body */}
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
            <>
              {loadingPages && (
                <div className="text-xs text-indigo-600 dark:text-indigo-400 animate-pulse">
                  Loading remaining books in series (up to {MAX_AUTO_LOAD_BOOKS})…
                </div>
              )}

              <div className="divide-y divide-gray-200 dark:divide-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
                {books.map((book) => {
                  const blocked = isBookBlocked(book);
                  const checked = selectedAsins.has(book.asin);
                  return (
                    <label
                      key={book.asin}
                      className={`flex items-center gap-3 px-4 py-2.5 text-sm ${
                        blocked
                          ? 'opacity-55 bg-gray-50 dark:bg-gray-800/40 cursor-not-allowed'
                          : 'hover:bg-gray-50 dark:hover:bg-gray-800/60 cursor-pointer'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!!blocked}
                        onChange={() => toggleAsin(book.asin)}
                        className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      <span className="w-12 text-xs font-mono text-gray-500 dark:text-gray-400 shrink-0">
                        {book.seriesPart ? `#${book.seriesPart}` : '—'}
                      </span>
                      <span className="flex-1 min-w-0 truncate font-medium text-gray-900 dark:text-gray-100">
                        {book.title}
                      </span>
                      {blocked === 'in_library' && (
                        <span className="px-2 py-0.5 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
                          In Library
                        </span>
                      )}
                      {blocked === 'requested' && (
                        <span className="px-2 py-0.5 text-xs rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300">
                          Requested
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>

              <label className="flex items-center gap-2.5 text-sm text-gray-700 dark:text-gray-300 pt-1">
                <input
                  type="checkbox"
                  checked={fallbackToSingle}
                  onChange={(e) => setFallbackToSingle(e.target.checked)}
                  className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                />
                Automatically search individually for any selected books missing from the pack
              </label>
            </>
          ) : (
            <>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runPackSearch(searchQuery);
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Custom series pack search query..."
                  className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100"
                />
                <button
                  type="submit"
                  disabled={searching}
                  className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 disabled:opacity-50"
                >
                  {searching ? 'Searching…' : 'Search'}
                </button>
              </form>

              {searchError && (
                <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-4 py-2.5 text-sm text-red-700 dark:text-red-300">
                  {searchError}
                </div>
              )}

              {submitError && (
                <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-4 py-2.5 text-sm text-red-700 dark:text-red-300">
                  {submitError}
                </div>
              )}

              {searching ? (
                <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
                  Searching indexers for series packs…
                </div>
              ) : hasSearched && results.length === 0 ? (
                <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
                  No series pack releases found. Try adjusting the search query above.
                </div>
              ) : (
                <div className="space-y-2">
                  {results.map((pack) => {
                    const key = pack.guid || pack.downloadUrl;
                    const busy = submittingGuid === key;
                    return (
                      <div
                        key={key}
                        className="rounded-xl border border-gray-200 dark:border-gray-700 p-3.5 flex flex-col sm:flex-row sm:items-center gap-3 hover:border-indigo-300 dark:hover:border-indigo-700 transition-colors"
                      >
                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="font-medium text-sm text-gray-900 dark:text-gray-100 break-words">
                            {pack.title}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                            <span className="font-medium text-gray-700 dark:text-gray-300">{pack.indexer}</span>
                            <span>•</span>
                            <span>{formatBytes(pack.size)}</span>
                            {pack.format && (
                              <>
                                <span>•</span>
                                <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 font-mono">
                                  {pack.format}
                                </span>
                              </>
                            )}
                            {pack.seeders !== undefined && (
                              <>
                                <span>•</span>
                                <span>{pack.seeders} seeders</span>
                              </>
                            )}
                            {pack.detectedRange && (
                              <span className="px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-medium">
                                Books {pack.detectedRange.start}–{pack.detectedRange.end}
                              </span>
                            )}
                            {!pack.detectedRange && pack.isLikelyPack && (
                              <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 font-medium">
                                Series Pack
                              </span>
                            )}
                          </div>
                          {pack.estimatedCoverageNote && (
                            <p className="text-xs text-gray-500 dark:text-gray-400">
                              {pack.estimatedCoverageNote}
                            </p>
                          )}
                        </div>
                        <button
                          onClick={() => void handleDownloadPack(pack)}
                          disabled={!!submittingGuid}
                          className="shrink-0 px-3.5 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
                        >
                          {busy ? 'Starting…' : 'Download Pack'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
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
                {selectedBooksList.length} of {books.length} book{books.length !== 1 ? 's' : ''} selected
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
                  onClick={handleGoToSearch}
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

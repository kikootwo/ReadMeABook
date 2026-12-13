/**
 * Component: Search Page
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Header } from '@/components/layout/Header';
import { AudiobookGrid } from '@/components/audiobooks/AudiobookGrid';
import { LoadMoreBar } from '@/components/ui/LoadMoreBar';
import { LanguageHiddenNote } from '@/components/ui/LanguageHiddenNote';
import { useSearch, Audiobook } from '@/lib/hooks/useAudiobooks';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { SectionToolbar } from '@/components/ui/SectionToolbar';
import { usePreferences } from '@/contexts/PreferencesContext';
import { SearchFilterPanel } from '@/components/search/SearchFilterPanel';
import { describeSearch, hasSearchFilters, readSearchFilters, type SearchFilters } from '@/lib/utils/search-filters';

export default function SearchPage() {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [filters, setFilters] = useState<SearchFilters>({});
  const [debouncedFilters, setDebouncedFilters] = useState<SearchFilters>({});
  const searchBoxRef = useRef<HTMLInputElement>(null);
  const { cardSize, setCardSize, squareCovers, setSquareCovers, hideAvailable, setHideAvailable } = usePreferences();

  // Debounce the search query and the filters together
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
      setDebouncedFilters(readSearchFilters((name) => filters[name]));
    }, 500);

    return () => clearTimeout(timer);
  }, [query, filters]);

  const hasSearch = !!debouncedQuery.trim() || hasSearchFilters(debouncedFilters);
  const filtered = hasSearchFilters(debouncedFilters);
  const searched = describeSearch(debouncedQuery, debouncedFilters);

  const { results, totalResults, hasMore, isLoading, isLoadingMore, loadMore, filterLanguage, hiddenCount } = useSearch(debouncedQuery, debouncedFilters);

  // Filter out available titles when hideAvailable is enabled
  const filteredResults = useMemo(
    () => hideAvailable ? results.filter((b: Audiobook) => !b.isAvailable && b.requestStatus !== 'completed') : results,
    [results, hideAvailable]
  );

  // Language filter on: nothing in the language yet, but Audible has more pages (the bar, not
  // "No results"). Read before hide-available, which empties the list for its own reason.
  const awaitingMore = !!filterLanguage && results.length === 0 && (hasMore || isLoadingMore);
  const languageEmpty = !!filterLanguage && hiddenCount > 0 && results.length === 0;
  // Filter on, hide-available hid every loaded result, Audible has more: the bar, not "No results found"
  const allLoadedAvailable = !!filterLanguage && results.length > 0 && filteredResults.length === 0 && hasMore;
  const barEmptyText = awaitingMore
    ? `No results in ${filterLanguage} so far`
    : allLoadedAvailable ? 'All results so far are already available' : undefined;

  const handleSearch = useCallback((e: React.FormEvent) => {
    e.preventDefault();
  }, []);

  // Zero results with filters: same action as the panel's Clear filters; the button goes with the
  // empty state, so focus moves to the search box
  const clearFilters = useCallback(() => {
    setFilters({});
    searchBoxRef.current?.focus();
  }, []);

  // Header count text: reflects filtered counts
  const visibleCount = filteredResults.length;
  const countText = hasMore && totalResults > 0
    ? `${visibleCount.toLocaleString()} of ${totalResults.toLocaleString()} result${totalResults !== 1 ? 's' : ''}`
    : visibleCount > 0
      ? `${visibleCount.toLocaleString()} result${visibleCount !== 1 ? 's' : ''}`
      : '';

  return (
    <ProtectedRoute>
      <div className="min-h-screen">
        <Header />

      <main className="container mx-auto px-4 py-8 max-w-7xl space-y-8">
        {/* Search Header */}
        <div className="text-center space-y-4">
          <h1 className="text-4xl font-bold text-gray-900 dark:text-gray-100">
            Search Audiobooks
          </h1>
          <p className="text-gray-600 dark:text-gray-400">
            Find and request any audiobook from Audible
          </p>
        </div>

        {/* Search Form */}
        <form onSubmit={handleSearch} className="max-w-3xl mx-auto">
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
              <svg
                className="h-5 w-5 text-gray-400"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                />
              </svg>
            </div>
            <input
              ref={searchBoxRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by title, author, or narrator..."
              className="w-full pl-12 pr-12 py-4 text-lg border-2 border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 placeholder-gray-400"
              autoFocus
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear search"
                className="absolute inset-y-0 right-0 pr-4 flex items-center text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>
            )}
          </div>
          <SearchFilterPanel value={filters} onChange={setFilters} />
        </form>

        {/* Results */}
        {hasSearch ? (
          <div className="space-y-6">
            {/* Sticky Results Header with Card Size Controls */}
            <div className="sticky top-14 sm:top-16 z-30 mb-4 sm:mb-6">
              <div className="bg-white/90 dark:bg-gray-800/90 backdrop-blur-md rounded-2xl px-4 sm:px-6 py-3 border border-gray-200/50 dark:border-gray-700/50 shadow-sm">
                <div className="flex items-center gap-3">
                  <div className="w-1 h-6 bg-gradient-to-b from-blue-500 to-purple-500 rounded-full" />
                  <h2 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100 truncate">
                    Search Results
                  </h2>
                  {!isLoading && countText && (
                    <span className="text-sm text-gray-600 dark:text-gray-400 hidden sm:inline whitespace-nowrap">
                      ({countText})
                    </span>
                  )}
                  <SectionToolbar
                    hideAvailable={hideAvailable}
                    onToggleHideAvailable={setHideAvailable}
                    squareCovers={squareCovers}
                    onToggleSquareCovers={setSquareCovers}
                    cardSize={cardSize}
                    onCardSizeChange={setCardSize}
                  />
                </div>
              </div>
            </div>

            <LanguageHiddenNote hiddenCount={hiddenCount} />

            {/* Results Grid */}
            {!(awaitingMore && !isLoadingMore) && !allLoadedAvailable && (
              <AudiobookGrid
                audiobooks={filteredResults}
                isLoading={isLoading || awaitingMore}
                emptyMessage={
                  languageEmpty
                    ? `No results in ${filterLanguage} for ${searched}`
                    : `No results found for ${searched}`
                }
                emptyAction={
                  filtered && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="mt-3 inline-flex items-center gap-1.5 min-h-[44px] px-4 py-2 text-sm font-medium text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Clear filters
                    </button>
                  )
                }
                cardSize={cardSize}
                squareCovers={squareCovers}
              />
            )}

            {/* Load More Bar */}
            {(filteredResults.length > 0 || barEmptyText) && (
              <LoadMoreBar
                loadedCount={filteredResults.length}
                totalCount={totalResults}
                hasMore={hasMore}
                isLoading={isLoadingMore}
                onLoadMore={loadMore}
                itemLabel="results"
                emptyText={barEmptyText}
              />
            )}
          </div>
        ) : (
          /* Empty State */
          <div className="text-center py-16 space-y-4">
            <svg
              className="mx-auto h-16 w-16 text-gray-400"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
            <p className="text-xl text-gray-600 dark:text-gray-400">
              Start typing to search for audiobooks
            </p>
            <p className="text-sm text-gray-500 dark:text-gray-500">
              Search by title, author, or narrator name
            </p>
          </div>
        )}
      </main>
      </div>
    </ProtectedRoute>
  );
}

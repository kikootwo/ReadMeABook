/**
 * Component: Series Detail Page
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { use, useCallback, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Header } from '@/components/layout/Header';
import { AudiobookGrid } from '@/components/audiobooks/AudiobookGrid';
import { LoadMoreBar } from '@/components/ui/LoadMoreBar';
import { LanguageHiddenNote } from '@/components/ui/LanguageHiddenNote';
import { SeriesDetailCard, SeriesDetailSkeleton } from '@/components/series/SeriesDetailCard';
import { SeriesPackModal } from '@/components/series/SeriesPackModal';
import { isSeriesBookBlocked } from '@/components/series/series-pack/SeriesPackBookStep';
import { SimilarSeriesRow, SimilarSeriesSkeleton } from '@/components/series/SimilarSeriesRow';
import { useSeriesDetail } from '@/lib/hooks/useSeries';
import { Audiobook } from '@/lib/hooks/useAudiobooks';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { SectionToolbar } from '@/components/ui/SectionToolbar';
import { usePreferences } from '@/contexts/PreferencesContext';
import { useAuth } from '@/contexts/AuthContext';

export default function SeriesDetailPage({
  params,
}: {
  params: Promise<{ asin: string }>;
}) {
  const { asin } = use(params);
  const router = useRouter();
  const searchParams = useSearchParams()!;
  const fromSeriesTitle = searchParams.get('from');
  const { series, hasMore, loadedPages, isLoading: seriesLoading, isLoadingMore, loadMore, mutate, filterLanguage, hiddenCount } = useSeriesDetail(asin);
  const { cardSize, setCardSize, squareCovers, setSquareCovers, hideAvailable, setHideAvailable } = usePreferences();
  const { user } = useAuth();
  const [packModalOpen, setPackModalOpen] = useState(false);

  const missingBookCount = useMemo(() => {
    if (!series) return 0;
    return series.books.filter((b: Audiobook) => !isSeriesBookBlocked(b)).length;
  }, [series]);

  const canDownloadPack =
    (user?.role === 'admin' || user?.permissions?.interactiveSearch !== false) &&
    (missingBookCount >= 2 || (missingBookCount >= 1 && hasMore));

  const handleBack = useCallback(() => {
    // Use browser back if we came from within the app, otherwise fallback to /series
    if (window.history.length > 1) {
      router.back();
    } else {
      router.push('/series');
    }
  }, [router]);

  // Filter out available titles when hideAvailable is enabled
  const filteredBooks = useMemo(
    () => series && hideAvailable
      ? series.books.filter((b: Audiobook) => !b.isAvailable && b.requestStatus !== 'completed')
      : series?.books ?? [],
    [series, hideAvailable]
  );

  // Language filter on: nothing in the language yet, but Audible has more pages. Read
  // before hide-available, which empties the list for its own reason.
  const loadedBooks = series?.books.length ?? 0;
  const awaitingMore = !!filterLanguage && loadedBooks === 0 && hasMore;
  const languageEmpty = !!filterLanguage && hiddenCount > 0 && loadedBooks === 0;
  // Filter on, hide-available hid every loaded book, Audible has more: the bar, not "No books found"
  const allLoadedAvailable = !!filterLanguage && loadedBooks > 0 && filteredBooks.length === 0 && hasMore;
  const barEmptyText = awaitingMore
    ? `No books in ${filterLanguage} so far`
    : allLoadedAvailable ? 'All books so far are already available' : undefined;
  // Audible's series total counts other-language books too: not shown while the filter is on
  const totalBooks = !filterLanguage && series && series.bookCount > 0 ? series.bookCount : undefined;

  // Header count text: reflects filtered counts
  const visibleCount = filteredBooks.length;
  const booksCountText = series
    ? hasMore && totalBooks && totalBooks > series.books.length
      ? `${visibleCount.toLocaleString()} of ${totalBooks.toLocaleString()} title${totalBooks !== 1 ? 's' : ''}`
      : visibleCount > 0
        ? `${visibleCount.toLocaleString()} title${visibleCount !== 1 ? 's' : ''}`
        : ''
    : '';

  return (
    <ProtectedRoute>
      <div className="min-h-screen">
        <Header />

        <main className="container mx-auto px-4 py-6 sm:py-8 max-w-7xl space-y-8">
          {/* Back navigation */}
          <button
            onClick={handleBack}
            className="inline-flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
            {fromSeriesTitle ? `Back to ${fromSeriesTitle}` : 'Back to Series'}
          </button>

          {/* Series Detail Card */}
          {seriesLoading ? (
            <SeriesDetailSkeleton squareCovers={squareCovers} />
          ) : series ? (
            <>
              <SeriesDetailCard
                series={series}
                squareCovers={squareCovers}
                canDownloadPack={canDownloadPack}
                onOpenPackModal={() => setPackModalOpen(true)}
              />
              <SeriesPackModal
                series={series}
                hasMorePages={hasMore}
                loadedPages={loadedPages}
                isOpen={packModalOpen}
                onClose={() => setPackModalOpen(false)}
                onSuccess={() => {
                  void mutate();
                }}
              />
            </>
          ) : (
            <div className="text-center py-16 space-y-4">
              <svg className="mx-auto h-16 w-16 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z" />
              </svg>
              <p className="text-xl text-gray-600 dark:text-gray-400">Series not found</p>
            </div>
          )}

          {/* Similar Series */}
          {seriesLoading ? (
            <SimilarSeriesSkeleton squareCovers={squareCovers} />
          ) : series && series.similarSeries.length > 0 ? (
            <SimilarSeriesRow series={series.similarSeries} currentSeriesTitle={series.title} squareCovers={squareCovers} />
          ) : null}

          {/* Books Section */}
          {series && (
            <div className="space-y-6">
              {/* Sticky Books Header */}
              <div className="sticky top-14 sm:top-16 z-30">
                <div className="bg-white/90 dark:bg-gray-800/90 backdrop-blur-md rounded-2xl px-4 sm:px-6 py-3 border border-gray-200/50 dark:border-gray-700/50 shadow-sm">
                  <div className="flex items-center gap-3">
                    <div className="w-1 h-6 bg-gradient-to-b from-blue-500 to-purple-500 rounded-full" />
                    <h2 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100 truncate">
                      Books in Series
                    </h2>
                    {booksCountText && (
                      <span className="text-sm text-gray-600 dark:text-gray-400 hidden sm:inline whitespace-nowrap">
                        ({booksCountText})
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

              {/* Books Grid (language filter on with nothing shown yet and more pages: the bar only) */}
              {!barEmptyText && (
                <AudiobookGrid
                  audiobooks={filteredBooks}
                  isLoading={seriesLoading}
                  emptyMessage={
                    languageEmpty
                      ? `No books in ${filterLanguage} found for ${series.title}`
                      : `No books found for ${series.title}`
                  }
                  cardSize={cardSize}
                  squareCovers={squareCovers}
                />
              )}

              {/* Load More Bar */}
              {(filteredBooks.length > 0 || barEmptyText) && (
                <LoadMoreBar
                  loadedCount={filteredBooks.length}
                  totalCount={totalBooks}
                  hasMore={hasMore}
                  isLoading={isLoadingMore}
                  onLoadMore={loadMore}
                  emptyText={barEmptyText}
                />
              )}
            </div>
          )}
        </main>
      </div>
    </ProtectedRoute>
  );
}

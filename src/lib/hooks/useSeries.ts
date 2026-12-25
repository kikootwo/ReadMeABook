/**
 * Component: Series Fetching Hooks
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useRef, useEffect, useCallback, useMemo } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { authenticatedFetcher, type FetchJSONError } from '@/lib/utils/api';
import { Audiobook } from './useAudiobooks';

export interface SeriesSummary {
  asin: string;
  title: string;
  bookCount: number;
  rating?: number;
  ratingCount?: number;
  tags: string[];
  coverArtUrl?: string;
  audibleUrl: string;
}

export interface SimilarSeries {
  asin: string;
  title: string;
  bookCount?: number;
  coverArtUrl?: string;
}

export interface SeriesDetail {
  asin: string;
  title: string;
  bookCount: number;
  rating?: number;
  ratingCount?: number;
  description?: string;
  tags: string[];
  books: Audiobook[];
  similarSeries: SimilarSeries[];
  audibleUrl: string;
}

export function useSeriesSearch(query: string) {
  const trimmed = query.trim();
  const endpoint = trimmed ? `/api/series/search?q=${encodeURIComponent(trimmed)}` : null;

  const { data, error, isLoading, mutate } = useSWR(endpoint, authenticatedFetcher, {
    revalidateOnFocus: false,
    dedupingInterval: 30000,
    // A failed search waits for the user's Try again: automatic retries would keep
    // asking Audible and flip the page back to the loading skeleton
    shouldRetryOnError: false,
  });

  const retry = useCallback(() => {
    void mutate();
  }, [mutate]);

  return {
    series: (data?.series || []) as SeriesSummary[],
    query: data?.query || '',
    /** Set only while the admin language filter is on */
    filterLanguage: data?.filterLanguage as string | undefined,
    hiddenCount: (data?.hiddenCount ?? 0) as number,
    isLoading: !!endpoint && isLoading,
    hasData: data !== undefined,
    error: error as FetchJSONError | undefined,
    retry,
  };
}

function dedupeByAsin<T extends { asin: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter(item => {
    if (seen.has(item.asin)) return false;
    seen.add(item.asin);
    return true;
  });
}

export function useSeriesDetail(asin: string | null) {
  const prevAsinRef = useRef<string | null>(null);

  const { data, error, size, setSize, isLoading, isValidating, mutate } = useSWRInfinite(
    (pageIndex, prevPageData) => {
      if (!asin) return null;
      if (pageIndex === 0) return `/api/series/${asin}?page=1`;
      if (!prevPageData?.hasMore) return null;
      return `/api/series/${asin}?page=${pageIndex + 1}`;
    },
    authenticatedFetcher,
    {
      revalidateOnFocus: false,
      dedupingInterval: 300000,
      revalidateFirstPage: false,
    }
  );

  // Reset when series changes
  useEffect(() => {
    if (asin !== prevAsinRef.current) {
      prevAsinRef.current = asin;
      setSize(1);
    }
  }, [asin, setSize]);

  // Merge pages: use first page's metadata, accumulate all books (memoized for referential stability)
  const series: SeriesDetail | null = useMemo(() => {
    const firstPageSeries = data?.[0]?.series as SeriesDetail | undefined;
    if (!firstPageSeries) return null;
    const allBooks = dedupeByAsin(data!.flatMap(page => page?.series?.books || [])) as Audiobook[];
    return { ...firstPageSeries, books: allBooks };
  }, [data]);

  const hasMore = !!(data && data.length > 0 && data[data.length - 1]?.hasMore);
  // Set only while the admin language filter is on
  const filterLanguage: string | undefined = data?.find(page => page?.filterLanguage)?.filterLanguage;
  const hiddenCount = data ? data.reduce((sum, page) => sum + (page?.hiddenCount ?? 0), 0) : 0;
  const isLoadingInitial = !data && !error && !!asin;
  const isLoadingMore = !!(data && typeof data[size - 1] === 'undefined' && isValidating);

  const loadMore = useCallback(() => {
    setSize(prev => prev + 1);
  }, [setSize]);

  return {
    series,
    hasMore,
    loadedPages: data?.length ?? 1,
    isLoading: isLoadingInitial || (!!asin && isLoading),
    isLoadingMore,
    loadMore,
    mutate,
    error,
    filterLanguage,
    hiddenCount,
  };
}

/**
 * Component: Audiobooks Fetching Hook
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useRef, useEffect, useCallback, useState } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { authenticatedFetcher } from '@/lib/utils/api';
import { searchQueryString, type SearchFilters } from '@/lib/utils/search-filters';

export interface Audiobook {
  asin: string;
  title: string;
  author: string;
  authorAsin?: string;
  narrator?: string;
  description?: string;
  coverArtUrl?: string;
  durationMinutes?: number;
  releaseDate?: string;
  rating?: number;
  genres?: string[];
  series?: string;         // Series name (e.g., "A Song of Ice and Fire")
  seriesPart?: string;     // Position in series (e.g., "1", "1.5")
  seriesAsin?: string;     // Audible ASIN for the series (links to /series/{asin})
  isAvailable?: boolean;  // Set by real-time matching against plex_library
  plexGuid?: string | null;
  dbId?: string | null;
  isRequested?: boolean;  // Set if ANY user has requested this audiobook
  requestStatus?: string | null;  // Status of request (if any)
  libraryAccess?: 'request' | 'requested' | 'denied';  // Own ASIN in the library, ABS requester tags on: may ask for access / asked / denied (absent otherwise)
  requestId?: string | null;  // ID of request (if any)
  requestedByUserId?: string | null;  // User id who requested (populated by audiobook-matcher; used to gate own-request interactive-search routing)
  requestedByUsername?: string | null;  // Username who requested (only if not current user)
  hasReportedIssue?: boolean;  // True if an open issue exists for this audiobook
  isIgnored?: boolean;  // True if this user has ignored this audiobook from auto-requests
  language?: string;
  formatType?: string;
  publisherName?: string;
}

export function useAudiobooks(type: 'popular' | 'new-releases', limit: number = 20, page: number = 1, hideAvailable: boolean = false) {
  const hideParam = hideAvailable ? '&hideAvailable=true' : '';
  const endpoint =
    type === 'popular'
      ? `/api/audiobooks/popular?page=${page}&limit=${limit}${hideParam}`
      : `/api/audiobooks/new-releases?page=${page}&limit=${limit}${hideParam}`;

  const { data, error, isLoading } = useSWR(endpoint, authenticatedFetcher, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    dedupingInterval: 60000, // Cache for 1 minute
  });

  return {
    audiobooks: data?.audiobooks || [],
    totalCount: data?.totalCount || 0,
    totalPages: data?.totalPages || 0,
    currentPage: data?.page || page,
    hasMore: data?.hasMore || false,
    message: data?.message || null,
    isLoading,
    error,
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

export function useSearch(query: string, filters: SearchFilters = {}) {
  // One string for the query and filters: it keys every page and a change resets paging
  const params = searchQueryString(query, filters);
  const prevParamsRef = useRef(params);

  const { data, error, size, setSize, isLoading, isValidating } = useSWRInfinite(
    (pageIndex, prevPageData) => {
      if (!params) return null;
      if (pageIndex > 0 && !prevPageData?.hasMore) return null;
      return `/api/audiobooks/search?${params}&page=${pageIndex + 1}`;
    },
    authenticatedFetcher,
    {
      revalidateOnFocus: false,
      dedupingInterval: 30000,
      revalidateFirstPage: false,
    }
  );

  // Reset to page 1 when the query or a filter changes
  useEffect(() => {
    if (params !== prevParamsRef.current) {
      prevParamsRef.current = params;
      setSize(1);
    }
  }, [params, setSize]);

  const results = data ? dedupeByAsin(data.flatMap(page => page?.results || [])) : [];
  const totalResults = data?.[0]?.totalResults || 0;
  const hasMore = !!(data && data.length > 0 && data[data.length - 1]?.hasMore);
  const isLoadingInitial = !data && !error && !!params;
  const isLoadingMore = !!(data && typeof data[size - 1] === 'undefined' && isValidating);

  // Admin language filter on (the response carries hiddenCount): a page can hold no
  // results while Audible has more. Load past it without a click, at most
  // MAX_AUTO_PAGE_LOADS pages in a row per query or click; then the Load more bar shows.
  const lastPage = data?.[data.length - 1];
  const filterLanguage: string | undefined = data?.find(page => page?.filterLanguage)?.filterLanguage;
  const hiddenCount = data ? data.reduce((sum, page) => sum + (page?.hiddenCount ?? 0), 0) : 0;
  // Pages the user asked for: page 1 of the search, plus each click. The rest were automatic.
  const [userPages, setUserPages] = useState({ params, pages: 1 });
  const autoCount = size - (userPages.params === params ? userPages.pages : 1);
  const emptyPageWithMore = !!(lastPage?.hasMore && lastPage.hiddenCount !== undefined && (lastPage.results?.length ?? 0) === 0 && !error);
  const skippingEmptyPage = emptyPageWithMore && autoCount < MAX_AUTO_PAGE_LOADS;
  const loadedPages = data?.length ?? 0;
  useEffect(() => {
    if (skippingEmptyPage && loadedPages === size && !isValidating) setSize(loadedPages + 1);
  }, [skippingEmptyPage, loadedPages, size, isValidating, setSize]);

  const loadMore = useCallback(() => {
    setUserPages({ params, pages: size + 1 });
    setSize(prev => prev + 1);
  }, [params, size, setSize]);

  return {
    results,
    totalResults,
    hasMore,
    isLoading: isLoadingInitial,
    isLoadingMore: isLoadingMore || skippingEmptyPage,
    loadMore,
    error,
    /** Set only while the admin language filter is on */
    filterLanguage,
    hiddenCount,
  };
}

/** Pages loaded in a row, without a click, past pages the language filter emptied */
export const MAX_AUTO_PAGE_LOADS = 4;

/** `retryOnError: false` turns off SWR's retry after a failed lookup (default: SWR retries) */
export function useAudiobookDetails(asin: string | null, { retryOnError = true }: { retryOnError?: boolean } = {}) {
  const endpoint = asin ? `/api/audiobooks/${asin}` : null;

  const { data, error, isLoading } = useSWR(endpoint, authenticatedFetcher, {
    revalidateOnFocus: false,
    dedupingInterval: 300000, // Cache for 5 minutes
    ...(retryOnError ? {} : { shouldRetryOnError: false }),
  });

  return {
    audiobook: data?.audiobook || null,
    audibleBaseUrl: data?.audibleBaseUrl || 'https://www.audible.com',
    isLoading,
    error,
  };
}

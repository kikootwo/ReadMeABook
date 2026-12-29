/**
 * Component: Requests Management Hook
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useState, useMemo } from 'react';
import useSWR, { mutate } from 'swr';
import useSWRInfinite from 'swr/infinite';
import { useAuth } from '@/contexts/AuthContext';
import { fetchWithAuth } from '@/lib/utils/api';
import { Audiobook } from './useAudiobooks';
import type { ReleaseLanguage } from '@/lib/utils/release-language-settings';

export interface Request {
  id: string;
  status: string;
  progress: number;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  preferredLanguage?: ReleaseLanguage | null;
  explicit?: boolean; // #542
  audiobook: {
    id: string;
    title: string;
    author: string;
    coverArtUrl?: string;
  };
  user: {
    id: string;
    plexUsername: string;
  };
}

const fetcher = (url: string) =>
  fetchWithAuth(url).then((res) => res.json());

export function useRequests(status?: string, limit: number = 50, myOnly: boolean = false) {
  const { accessToken } = useAuth();

  const params = new URLSearchParams();
  if (status) params.append('status', status);
  if (limit) params.append('limit', limit.toString());
  if (myOnly) params.append('myOnly', 'true');

  const endpoint = accessToken ? `/api/requests?${params.toString()}` : null;

  const { data, error, isLoading } = useSWR(
    endpoint,
    fetcher,
    {
      refreshInterval: 5000, // Refresh every 5 seconds for real-time updates
    }
  );

  return {
    requests: data?.requests || [],
    isLoading,
    error,
  };
}

// ── Active statuses that warrant live polling ────────────────────────────────
const ACTIVE_STATUSES = new Set([
  'pending', 'awaiting_search', 'awaiting_approval',
  'searching', 'downloading', 'processing', 'awaiting_import',
]);

export type RequestFilterGroup = 'all' | 'active' | 'waiting' | 'completed' | 'failed' | 'cancelled';

export interface RequestCounts {
  all: number;
  active: number;
  waiting: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface RequestPage {
  requests: Request[];
  nextCursor: string | null;
  counts: RequestCounts;
}

const PAGE_SIZE = 20;

/**
 * Paginated hook for "My Requests" page.
 * Uses SWRInfinite for cursor-based pagination.
 * Polls only when active requests are present.
 */
export function useMyRequests(filter: RequestFilterGroup) {
  const { accessToken } = useAuth();

  const getKey = (pageIndex: number, previousPage: RequestPage | null): string | null => {
    if (!accessToken) return null;
    if (previousPage && !previousPage.nextCursor) return null; // reached end

    const params = new URLSearchParams();
    params.set('myOnly', 'true');
    params.set('take', String(PAGE_SIZE));
    if (filter !== 'all') params.set('status', filter);
    if (pageIndex > 0 && previousPage?.nextCursor) {
      params.set('cursor', previousPage.nextCursor);
    }
    return `/api/requests?${params.toString()}`;
  };

  const { data, error, isLoading, isValidating, size, setSize, mutate: revalidate } =
    useSWRInfinite<RequestPage>(getKey, fetcher, {
      revalidateFirstPage: true,
      revalidateOnFocus: false,
      // Smart polling: refresh every 5s only when active requests exist
      refreshInterval: (data) => {
        if (!data) return 5000;
        const hasActive = data.some(page =>
          page.requests.some(r => ACTIVE_STATUSES.has(r.status))
        );
        return hasActive ? 5000 : 0;
      },
    });

  const allRequests = useMemo(
    () => data?.flatMap(page => page.requests) ?? [],
    [data]
  );

  // Counts come from the first page (always the authoritative totals)
  const counts: RequestCounts = data?.[0]?.counts ?? {
    all: 0, active: 0, waiting: 0, completed: 0, failed: 0, cancelled: 0,
  };

  const hasMore = data ? !!data[data.length - 1]?.nextCursor : false;
  const isLoadingMore = isValidating && size > 1 && !data?.[size - 1];
  const isEmpty = !isLoading && allRequests.length === 0;

  const loadMore = () => setSize(s => s + 1);

  return {
    requests: allRequests,
    counts,
    hasMore,
    isLoading,
    isLoadingMore,
    isEmpty,
    loadMore,
    revalidate,
  };
}

export function useRequest(requestId: string) {
  const { accessToken } = useAuth();

  const endpoint = accessToken && requestId ? `/api/requests/${requestId}` : null;

  const { data, error, isLoading } = useSWR(
    endpoint,
    fetcher,
    {
      refreshInterval: 3000, // Refresh every 3 seconds for progress updates
    }
  );

  return {
    request: data?.request || null,
    isLoading,
    error,
  };
}

export function useCreateRequest() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createRequest = async (audiobook: Audiobook, options?: { skipAutoSearch?: boolean; explicit?: boolean; preferredLanguage?: ReleaseLanguage }) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const queryParams = options?.skipAutoSearch ? '?skipAutoSearch=true' : '';
      const response = await fetchWithAuth(`/api/requests${queryParams}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ audiobook, preferredLanguage: options?.preferredLanguage, ...(options?.explicit ? { explicit: true } : {}) }),
      });

      const data = await response.json();

      if (!response.ok) {
        // Handle specific error types with custom messages
        if (data.error === 'BeingProcessed') {
          throw new Error('This audiobook is being processed. It will be available in your library soon.');
        }
        if (data.error === 'AlreadyAvailable') {
          throw new Error('This audiobook is already in your Plex library.');
        }
        throw new Error(data.message || 'Failed to create request');
      }

      // Revalidate requests list
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));

      // Revalidate audiobook lists to update button states
      mutate((key) => typeof key === 'string' && key.includes('/api/audiobooks'));

      return data.request;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { createRequest, isLoading, error };
}

export function useCancelRequest() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cancelRequest = async (requestId: string) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(`/api/requests/${requestId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'cancel' }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Failed to cancel request');
      }

      // Revalidate requests
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));

      return data.request;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { cancelRequest, isLoading, error };
}

export function useManualSearch() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const triggerManualSearch = async (requestId: string) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(`/api/requests/${requestId}/manual-search`, {
        method: 'POST',
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Failed to trigger manual search');
      }

      // Revalidate requests
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));

      return data.request;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { triggerManualSearch, isLoading, error };
}

// ==================== ASIN-based Ebook Hooks ====================
// These hooks are used for requesting ebooks from the audiobook details modal
// where we only have an ASIN, not an existing request ID

export interface EbookStatus {
  ebookSourcesEnabled: boolean;
  hasActiveEbookRequest: boolean;
  existingEbookStatus: string | null;
  existingEbookRequestId: string | null;
}

export function useEbookStatus(asin: string | null) {
  const { accessToken } = useAuth();

  const endpoint = accessToken && asin ? `/api/audiobooks/${asin}/ebook-status` : null;

  const { data, error, isLoading, mutate: revalidate } = useSWR<EbookStatus>(
    endpoint,
    fetcher,
    {
      refreshInterval: 10000, // Refresh every 10 seconds
    }
  );

  return {
    ebookStatus: data || null,
    isLoading,
    error,
    revalidate,
  };
}

interface DownloadStatus {
  downloadAvailable: boolean;
  requestId: string | null;
}

export function useDownloadStatus(asin: string | null) {
  const { accessToken } = useAuth();

  const endpoint = accessToken && asin ? `/api/audiobooks/${asin}/download-status` : null;

  const { data, isLoading } = useSWR<DownloadStatus>(endpoint, fetcher);

  return {
    downloadAvailable: data?.downloadAvailable ?? false,
    requestId: data?.requestId ?? null,
    isLoading,
  };
}

export { useInteractiveSearch, useSelectTorrent, useSearchTorrents, useRequestWithTorrent } from './useTorrentRequests';
export { useInteractiveSearchEbook, useSelectEbook, useFetchEbookByAsin, useInteractiveSearchEbookByAsin, useSelectEbookByAsin } from './useEbookRequests';

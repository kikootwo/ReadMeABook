/**
 * Component: Interactive audiobook request hooks
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useState } from 'react';
import { mutate } from 'swr';
import { useAuth } from '@/contexts/AuthContext';
import { fetchWithAuth } from '@/lib/utils/api';
import type { SearchFailureSummary } from '@/lib/utils/indexer-search-failures';
import { Audiobook } from './useAudiobooks';
import type { ReleaseLanguage } from '@/lib/utils/release-language-settings';

export function useInteractiveSearch() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchFailures, setSearchFailures] = useState<SearchFailureSummary | null>(null);

  const searchTorrents = async (requestId: string, customTitle?: string) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);
    setSearchFailures(null);

    try {
      const response = await fetchWithAuth(`/api/requests/${requestId}/interactive-search`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: customTitle ? JSON.stringify({ customTitle }) : undefined,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Failed to search for torrents');
      }

      setSearchFailures(data.searchFailures ?? null); // some indexer searches failed (#522)
      return data.results || [];
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { searchTorrents, isLoading, error, searchFailures };
}

export function useSelectTorrent() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectTorrent = async (requestId: string, torrent: any) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(`/api/requests/${requestId}/select-torrent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ torrent }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Failed to download torrent');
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

  return { selectTorrent, isLoading, error };
}

export function useSearchTorrents() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchFailures, setSearchFailures] = useState<SearchFailureSummary | null>(null);

  /** exactTitle: the user edited the title, so it is sent as given (no fallback queries, #316) */
  const searchTorrents = async (title: string, author: string, asin?: string, exactTitle?: boolean, preferredLanguage?: ReleaseLanguage) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);
    setSearchFailures(null);

    try {
      const response = await fetchWithAuth('/api/audiobooks/search-torrents', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title, author, asin, preferredLanguage, ...(exactTitle ? { exactTitle: true } : {}) }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Failed to search for torrents');
      }

      setSearchFailures(data.searchFailures ?? null); // some indexer searches failed (#522)
      return data.results || [];
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { searchTorrents, isLoading, error, searchFailures };
}

export function useRequestWithTorrent() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestWithTorrent = async (audiobook: Audiobook, torrent: any, options?: { explicit?: boolean; preferredLanguage?: ReleaseLanguage }) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth('/api/audiobooks/request-with-torrent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ audiobook, torrent, preferredLanguage: options?.preferredLanguage, ...(options?.explicit ? { explicit: true } : {}) }),
      });

      const data = await response.json();

      if (!response.ok) {
        // Handle specific error types with custom messages
        if (data.error === 'BeingProcessed') {
          throw new Error('This audiobook is being processed. It will be available in your library soon.');
        }
        if (data.error === 'AlreadyAvailable') {
          throw new Error('This audiobook is already in your library.');
        }
        throw new Error(data.message || 'Failed to create request and download torrent');
      }

      // Revalidate requests
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));

      // Revalidate audiobook lists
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

  return { requestWithTorrent, isLoading, error };
}

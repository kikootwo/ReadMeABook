/**
 * Component: Interactive ebook request hooks
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useState } from 'react';
import { mutate } from 'swr';
import { useAuth } from '@/contexts/AuthContext';
import { fetchWithAuth } from '@/lib/utils/api';
import type { SearchFailureSummary } from '@/lib/utils/indexer-search-failures';

export function useInteractiveSearchEbook() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchFailures, setSearchFailures] = useState<SearchFailureSummary | null>(null);

  const searchEbooks = async (requestId: string, customTitle?: string) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);
    setSearchFailures(null);

    try {
      const response = await fetchWithAuth(`/api/requests/${requestId}/interactive-search-ebook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: customTitle ? JSON.stringify({ customTitle }) : undefined,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || 'Failed to search for ebooks');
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

  return { searchEbooks, isLoading, error, searchFailures };
}

export function useSelectEbook() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectEbook = async (requestId: string, ebook: any) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(`/api/requests/${requestId}/select-ebook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ebook }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || 'Failed to download ebook');
      }

      // Revalidate requests
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));

      return data;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { selectEbook, isLoading, error };
}

export function useFetchEbookByAsin() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchEbook = async (asin: string) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(`/api/audiobooks/${asin}/fetch-ebook`, {
        method: 'POST',
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || 'Failed to request ebook');
      }

      // Revalidate requests and ebook status
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));
      mutate((key) => typeof key === 'string' && key.includes('/api/audiobooks'));

      return data;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { fetchEbook, isLoading, error };
}

export function useInteractiveSearchEbookByAsin() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchFailures, setSearchFailures] = useState<SearchFailureSummary | null>(null);

  const searchEbooks = async (asin: string, customTitle?: string) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);
    setSearchFailures(null);

    try {
      const response = await fetchWithAuth(`/api/audiobooks/${asin}/interactive-search-ebook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: customTitle ? JSON.stringify({ customTitle }) : undefined,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || 'Failed to search for ebooks');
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

  return { searchEbooks, isLoading, error, searchFailures };
}

export function useSelectEbookByAsin() {
  const { accessToken } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectEbook = async (asin: string, ebook: any) => {
    if (!accessToken) {
      throw new Error('Not authenticated');
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(`/api/audiobooks/${asin}/select-ebook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ebook }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || 'Failed to download ebook');
      }

      // Revalidate requests and ebook status
      mutate((key) => typeof key === 'string' && key.includes('/api/requests'));
      mutate((key) => typeof key === 'string' && key.includes('/api/audiobooks'));

      return data;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  return { selectEbook, isLoading, error };
}

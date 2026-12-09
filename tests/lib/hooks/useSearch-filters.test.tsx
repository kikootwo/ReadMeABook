/**
 * Component: useSearch Filter Paging Tests (title / author / narrator)
 * Documentation: documentation/frontend/components.md
 *
 * Real SWR, fake fetcher: the filters are part of every page URL, "Load more" keeps them,
 * and changing a filter starts again at page 1.
 */

// @vitest-environment jsdom

import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Plain holder: the config's mockReset clears vi.fn implementations per test
const fetcher = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('@/lib/utils/api', () => ({
  authenticatedFetcher: async (url: string) => {
    fetcher.urls.push(url);
    return { success: true, results: [], hasMore: true };
  },
}));

import { useSearch } from '@/lib/hooks/useAudiobooks';

type Filters = { title?: string; author?: string; narrator?: string };

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const params = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);

beforeEach(() => {
  fetcher.urls = [];
});

describe('useSearch with filters', () => {
  it('requests nothing when the query is empty and every filter is blank', async () => {
    const { result } = renderHook(() => useSearch('', { author: '  ', title: '' } as Filters), { wrapper });
    await settle();

    expect(fetcher.urls).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it('a filter alone searches, without a q parameter, with the value trimmed', async () => {
    renderHook(() => useSearch('', { narrator: ' Ray Porter ' } as Filters), { wrapper });
    await waitFor(() => expect(fetcher.urls).toHaveLength(1));

    expect(params(fetcher.urls[0])).toEqual({ narrator: 'Ray Porter', page: '1' });
  });

  it('a keyword search with no filters asks for the same URL as before', async () => {
    renderHook(() => useSearch('old'), { wrapper });
    await waitFor(() => expect(fetcher.urls).toHaveLength(1));

    expect(fetcher.urls[0]).toBe('/api/audiobooks/search?q=old&page=1');
  });

  it('Load more keeps the filters; a filter change starts again at page 1', async () => {
    const { result, rerender } = renderHook(({ filters }: { filters: Filters }) => useSearch('dune', filters), {
      wrapper,
      initialProps: { filters: { author: 'Frank Herbert' } as Filters },
    });
    await waitFor(() => expect(fetcher.urls).toHaveLength(1));

    act(() => result.current.loadMore());
    await waitFor(() => expect(fetcher.urls).toHaveLength(2));
    expect(fetcher.urls.map(params)).toEqual([
      { q: 'dune', author: 'Frank Herbert', page: '1' },
      { q: 'dune', author: 'Frank Herbert', page: '2' },
    ]);

    rerender({ filters: { author: 'Frank Herbert', narrator: 'Scott Brick & Others' } });
    await waitFor(() => expect(fetcher.urls.length).toBeGreaterThan(2));
    await settle();

    // Only page 1 of the new filters: the pages already loaded are not carried over
    expect([...new Set(fetcher.urls.slice(2))].map(params)).toEqual([
      { q: 'dune', author: 'Frank Herbert', narrator: 'Scott Brick & Others', page: '1' },
    ]);
  });

  it('the same filters in a new object do not reset the pages already loaded', async () => {
    const { result, rerender } = renderHook(({ filters }: { filters: Filters }) => useSearch('dune', filters), {
      wrapper,
      initialProps: { filters: { title: 'Messiah' } as Filters },
    });
    await waitFor(() => expect(fetcher.urls).toHaveLength(1));
    act(() => result.current.loadMore());
    await waitFor(() => expect(fetcher.urls).toHaveLength(2));

    rerender({ filters: { title: 'Messiah' } });
    await settle();

    expect(fetcher.urls.map((u) => params(u).page)).toEqual(['1', '2']);
  });
});

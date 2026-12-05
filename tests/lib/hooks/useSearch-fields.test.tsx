/**
 * Component: useSearch Field Filter Tests
 * Documentation: documentation/integrations/audible.md#search-field-filters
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
import type { SearchFields } from '@/lib/utils/search-fields';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

beforeEach(() => {
  fetcher.urls = [];
});

describe('useSearch with field filters', () => {
  it('requests nothing for an empty query and blank filters', async () => {
    const { result } = renderHook(() => useSearch('', { author: '  ' }), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fetcher.urls).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it('puts the filters in every page URL and starts again at page 1 when one changes', async () => {
    const { result, rerender } = renderHook(({ fields }: { fields: SearchFields }) => useSearch('dune', fields), {
      wrapper,
      initialProps: { fields: { author: 'Frank Herbert' } as SearchFields },
    });
    await waitFor(() => expect(fetcher.urls).toHaveLength(1));

    act(() => result.current.loadMore());
    await waitFor(() => expect(fetcher.urls).toHaveLength(2));
    expect(fetcher.urls).toEqual([
      '/api/audiobooks/search?q=dune&author=Frank+Herbert&page=1',
      '/api/audiobooks/search?q=dune&author=Frank+Herbert&page=2',
    ]);

    rerender({ fields: { narrator: 'A & B' } });
    await waitFor(() => expect(fetcher.urls.length).toBeGreaterThan(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Only page 1 of the new filters: the two pages already loaded are not carried over
    expect([...new Set(fetcher.urls.slice(2))]).toEqual(['/api/audiobooks/search?q=dune&narrator=A+%26+B&page=1']);
  });
});

/**
 * Component: Search Page Tests
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockAuthState } from '../helpers/mock-auth';
import { resetMockRouter } from '../helpers/mock-next-navigation';

const loadMoreMock = vi.hoisted(() => vi.fn());
const useSearchMock = vi.hoisted(() => vi.fn());
const usePreferencesMock = vi.hoisted(() => ({
  cardSize: 5,
  setCardSize: vi.fn(),
  squareCovers: false,
  setSquareCovers: vi.fn(),
  hideAvailable: false,
  setHideAvailable: vi.fn(),
}));

vi.mock('@/lib/hooks/useAudiobooks', () => ({
  useSearch: useSearchMock,
  Audiobook: {},
}));

vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferences: () => usePreferencesMock,
}));

vi.mock('@/components/auth/ProtectedRoute', () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/layout/Header', () => ({
  Header: () => <div data-testid="header" />,
}));

vi.mock('@/components/audiobooks/AudiobookGrid', () => ({
  AudiobookGrid: ({
    audiobooks,
    emptyMessage,
    cardSize,
  }: {
    audiobooks: any[];
    emptyMessage: string;
    cardSize?: number;
  }) => (
    <div data-testid="grid" data-count={audiobooks.length} data-size={cardSize}>
      <span>{emptyMessage}</span>
    </div>
  ),
}));

vi.mock('@/components/ui/SectionToolbar', () => ({
  SectionToolbar: () => <div data-testid="section-toolbar" />,
}));

vi.mock('@/components/ui/LoadMoreBar', () => ({
  LoadMoreBar: ({
    hasMore,
    isLoading,
    onLoadMore,
  }: {
    loadedCount: number;
    totalCount?: number;
    hasMore: boolean;
    isLoading: boolean;
    onLoadMore: () => void;
    itemLabel?: string;
  }) =>
    hasMore ? (
      <button onClick={onLoadMore} disabled={isLoading}>
        Load more
      </button>
    ) : (
      <div data-testid="all-loaded">All loaded</div>
    ),
}));

describe('SearchPage', () => {
  beforeEach(() => {
    resetMockAuthState();
    resetMockRouter();
    useSearchMock.mockReset();
    loadMoreMock.mockReset();
    usePreferencesMock.cardSize = 5;
    usePreferencesMock.setCardSize.mockReset();
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the empty state before a search query is entered', async () => {
    useSearchMock.mockReturnValue({
      results: [],
      totalResults: 0,
      hasMore: false,
      isLoading: false,
      isLoadingMore: false,
      loadMore: loadMoreMock,
    });

    const { default: SearchPage } = await import('@/app/search/page');
    render(<SearchPage />);

    expect(screen.getByText('Start typing to search for audiobooks')).toBeInTheDocument();
    expect(useSearchMock).toHaveBeenCalledWith('', {});
  });

  it('debounces search input and loads more results', async () => {
    useSearchMock.mockReturnValue({
      results: [{ asin: 'a1', title: 'Book One', author: 'Author' }],
      totalResults: 2,
      hasMore: true,
      isLoading: false,
      isLoadingMore: false,
      loadMore: loadMoreMock,
    });

    const { default: SearchPage } = await import('@/app/search/page');
    render(<SearchPage />);

    const input = screen.getByPlaceholderText('Search by title, author, or narrator...');
    fireEvent.change(input, { target: { value: 'Dune' } });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    expect(screen.getByText('Search Results')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
    expect(screen.getByTestId('grid')).toHaveAttribute('data-count', '1');

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    expect(loadMoreMock).toHaveBeenCalled();
  });

  describe('Filters disclosure', () => {
    const noResults = () =>
      useSearchMock.mockReturnValue({
        results: [],
        totalResults: 0,
        hasMore: false,
        isLoading: false,
        isLoadingMore: false,
        loadMore: loadMoreMock,
      });
    const renderPage = async () => {
      const { default: SearchPage } = await import('@/app/search/page');
      render(<SearchPage />);
    };
    const tick = (ms: number) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
      });

    it('is collapsed by default: a Filters button with aria-expanded false and the fields hidden', async () => {
      noResults();
      await renderPage();

      const toggle = screen.getByRole('button', { name: 'Filters' });
      expect(toggle).toHaveAttribute('type', 'button');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByLabelText('Title')).not.toBeVisible();
      expect(screen.getByLabelText('Author')).not.toBeVisible();
      expect(screen.getByLabelText('Narrator')).not.toBeVisible();
      expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    });

    it('opens and closes from the button, which controls the panel holding the three fields', async () => {
      noResults();
      await renderPage();

      const toggle = screen.getByRole('button', { name: 'Filters' });
      fireEvent.click(toggle);

      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const panel = document.getElementById(toggle.getAttribute('aria-controls') || '');
      expect(panel).not.toBeNull();
      for (const label of ['Title', 'Author', 'Narrator']) {
        expect(screen.getByLabelText(label)).toBeVisible();
        expect(panel).toContainElement(screen.getByLabelText(label));
      }

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByLabelText('Title')).not.toBeVisible();
    });

    it('debounces a filter like the search box, then searches on the filter alone, trimmed', async () => {
      noResults();
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Filters' }));

      fireEvent.change(screen.getByLabelText('Author'), { target: { value: ' Brandon Sanderson ' } });
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: '   ' } });
      await tick(400);
      expect(useSearchMock).toHaveBeenLastCalledWith('', {});
      expect(screen.getByText('Start typing to search for audiobooks')).toBeInTheDocument();

      await tick(100);
      expect(useSearchMock).toHaveBeenLastCalledWith('', { author: 'Brandon Sanderson' });
      expect(screen.getByText('Search Results')).toBeInTheDocument();
    });

    it('the empty result message names the keywords and the filters searched for', async () => {
      noResults();
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Filters' }));

      fireEvent.change(screen.getByLabelText('Narrator'), { target: { value: 'Ray Porter' } });
      await tick(500);
      expect(screen.getByText('No results found for narrator "Ray Porter"')).toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText('Search by title, author, or narrator...'), { target: { value: 'dune' } });
      fireEvent.change(screen.getByLabelText('Author'), { target: { value: 'Frank Herbert' } });
      await tick(500);
      expect(useSearchMock).toHaveBeenLastCalledWith('dune', { author: 'Frank Herbert', narrator: 'Ray Porter' });
      expect(screen.getByText('No results found for "dune", author "Frank Herbert", narrator "Ray Porter"')).toBeInTheDocument();
    });

    it('Clear filters shows only while a filter has a value, empties every field and returns to the start state', async () => {
      noResults();
      await renderPage();
      const toggle = screen.getByRole('button', { name: 'Filters' });
      fireEvent.click(toggle);
      expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

      fireEvent.change(screen.getByLabelText('Title'), { target: { value: '  ' } });
      expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mistborn' } });
      fireEvent.change(screen.getByLabelText('Narrator'), { target: { value: 'Michael Kramer' } });
      await tick(500);
      // No count or badge: the button's name stays "Filters" while filters are set
      expect(screen.getByRole('button', { name: 'Filters' })).toBe(toggle);
      const clear = screen.getByRole('button', { name: 'Clear filters' });
      expect(document.getElementById(toggle.getAttribute('aria-controls') || '')).toContainElement(clear);

      fireEvent.click(clear);
      expect(screen.getByLabelText('Title')).toHaveValue('');
      expect(screen.getByLabelText('Narrator')).toHaveValue('');
      expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
      await tick(500);
      expect(useSearchMock).toHaveBeenLastCalledWith('', {});
      expect(screen.getByText('Start typing to search for audiobooks')).toBeInTheDocument();
    });
  });
});

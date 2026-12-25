/**
 * Component: Series Pack Book Selection Step
 * Documentation: documentation/features/series-pack-download.md
 */

'use client';

import React from 'react';
import type { Audiobook } from '@/lib/hooks/useAudiobooks';

export function isSeriesBookBlocked(book: Audiobook): 'in_library' | 'requested' | null {
  if (book.isAvailable || book.requestStatus === 'available' || book.requestStatus === 'completed') {
    return 'in_library';
  }
  if (
    book.requestStatus &&
    ['pending', 'awaiting_approval', 'searching', 'downloading', 'processing', 'downloaded', 'awaiting_search', 'awaiting_import'].includes(book.requestStatus)
  ) {
    return 'requested';
  }
  return null;
}

interface SeriesPackBookStepProps {
  books: Audiobook[];
  selectedAsins: Set<string>;
  loadingPages: boolean;
  maxAutoLoad: number;
  fallbackToSingle: boolean;
  onToggleAsin: (asin: string) => void;
  onFallbackChange: (checked: boolean) => void;
}

export function SeriesPackBookStep({
  books,
  selectedAsins,
  loadingPages,
  maxAutoLoad,
  fallbackToSingle,
  onToggleAsin,
  onFallbackChange,
}: SeriesPackBookStepProps) {
  return (
    <>
      {loadingPages && (
        <div className="text-xs text-indigo-600 dark:text-indigo-400 animate-pulse">
          Loading remaining books in series (up to {maxAutoLoad})…
        </div>
      )}

      <div className="divide-y divide-gray-200 dark:divide-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
        {books.map((book) => {
          const blocked = isSeriesBookBlocked(book);
          const checked = selectedAsins.has(book.asin);
          return (
            <label
              key={book.asin}
              className={`flex items-center gap-3 px-4 py-2.5 text-sm ${
                blocked
                  ? 'opacity-55 bg-gray-50 dark:bg-gray-800/40 cursor-not-allowed'
                  : 'hover:bg-gray-50 dark:hover:bg-gray-800/60 cursor-pointer'
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={!!blocked}
                onChange={() => onToggleAsin(book.asin)}
                className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
              />
              <span className="w-12 text-xs font-mono text-gray-500 dark:text-gray-400 shrink-0">
                {book.seriesPart ? `#${book.seriesPart}` : '—'}
              </span>
              <span className="flex-1 min-w-0 truncate font-medium text-gray-900 dark:text-gray-100">
                {book.title}
              </span>
              {blocked === 'in_library' && (
                <span className="px-2 py-0.5 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
                  In Library
                </span>
              )}
              {blocked === 'requested' && (
                <span className="px-2 py-0.5 text-xs rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300">
                  Requested
                </span>
              )}
            </label>
          );
        })}
      </div>

      <label className="flex items-center gap-2.5 text-sm text-gray-700 dark:text-gray-300 pt-1">
        <input
          type="checkbox"
          checked={fallbackToSingle}
          onChange={(e) => onFallbackChange(e.target.checked)}
          className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
        />
        Automatically search individually for any selected books missing from the pack
      </label>
    </>
  );
}

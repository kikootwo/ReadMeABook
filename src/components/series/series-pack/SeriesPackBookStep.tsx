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

function formatDuration(minutes?: number | null): string | null {
  if (!minutes || minutes <= 0) return null;
  const hrs = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  if (hrs === 0) return `${mins}m`;
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

interface SeriesPackBookStepProps {
  books: Audiobook[];
  selectedAsins: Set<string>;
  loadingPages: boolean;
  maxAutoLoad: number;
  fallbackToSingle: boolean;
  onToggleAsin: (asin: string) => void;
  onSelectAll: () => void;
  onSelectNumberedOnly: () => void;
  onClearSelection: () => void;
  onFallbackChange: (checked: boolean) => void;
}

export function SeriesPackBookStep({
  books,
  selectedAsins,
  loadingPages,
  maxAutoLoad,
  fallbackToSingle,
  onToggleAsin,
  onSelectAll,
  onSelectNumberedOnly,
  onClearSelection,
  onFallbackChange,
}: SeriesPackBookStepProps) {
  const hasUnnumbered = books.some((b) => !b.seriesPart && !isSeriesBookBlocked(b));

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {loadingPages ? (
          <div className="text-xs text-indigo-600 dark:text-indigo-400 animate-pulse">
            Loading remaining books in series (up to {maxAutoLoad})…
          </div>
        ) : (
          <div className="text-xs text-gray-500 dark:text-gray-400">
            Select which titles to include from the pack
          </div>
        )}

        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={onSelectAll}
            className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
          >
            Select all
          </button>
          {hasUnnumbered && (
            <>
              <span className="text-gray-300 dark:text-gray-600">·</span>
              <button
                type="button"
                onClick={onSelectNumberedOnly}
                className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
              >
                Numbered only
              </button>
            </>
          )}
          <span className="text-gray-300 dark:text-gray-600">·</span>
          <button
            type="button"
            onClick={onClearSelection}
            className="text-gray-500 dark:text-gray-400 hover:underline"
          >
            Clear
          </button>
        </div>
      </div>

      <div className="divide-y divide-gray-200 dark:divide-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
        {books.map((book) => {
          const blocked = isSeriesBookBlocked(book);
          const checked = selectedAsins.has(book.asin);
          const duration = formatDuration(book.durationMinutes);
          const metaLine = [book.narrator, duration].filter(Boolean).join(' · ');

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
                className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 shrink-0"
              />
              <span className="w-14 shrink-0">
                {book.seriesPart ? (
                  <span className="text-xs font-mono text-gray-500 dark:text-gray-400">
                    #{book.seriesPart}
                  </span>
                ) : (
                  <span
                    title="Unnumbered on Audible (companion, anthology, or alternate edition)"
                    className="inline-block px-1.5 py-0.5 text-[10px] font-medium rounded bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400"
                  >
                    Extra
                  </span>
                )}
              </span>
              <div className="flex-1 min-w-0">
                <div className="truncate font-medium text-gray-900 dark:text-gray-100">
                  {book.title}
                </div>
                {metaLine && (
                  <div className="truncate text-xs text-gray-500 dark:text-gray-400">
                    {metaLine}
                  </div>
                )}
              </div>
              {blocked === 'in_library' && (
                <span className="px-2 py-0.5 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 shrink-0">
                  In Library
                </span>
              )}
              {blocked === 'requested' && (
                <span className="px-2 py-0.5 text-xs rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 shrink-0">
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

/**
 * Component: Series Pack Search Results Step
 * Documentation: documentation/features/series-pack-download.md
 */

'use client';

import React from 'react';

export interface RankedSeriesPackResult {
  indexer: string;
  indexerId?: number;
  title: string;
  size: number;
  seeders?: number;
  leechers?: number;
  publishDate?: string;
  downloadUrl: string;
  infoUrl?: string;
  infoHash?: string;
  guid: string;
  format?: 'M4B' | 'M4A' | 'MP3' | 'FLAC' | 'OTHER';
  bitrate?: string;
  hasChapters?: boolean;
  flags?: string[];
  protocol?: string;
  score: number;
  finalScore: number;
  detectedRange?: { start: number; end: number };
  isLikelyPack: boolean;
  estimatedCoverageNote: string;
  breakdown?: { notes?: string[] };
}

export function getSeriesPackKey(pack: RankedSeriesPackResult): string {
  return `${pack.indexerId ?? pack.indexer}|${pack.guid || pack.downloadUrl || pack.title}`;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return 'Unknown';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

interface SeriesPackSearchStepProps {
  searchQuery: string;
  searching: boolean;
  hasSearched: boolean;
  searchError: string | null;
  submitError: string | null;
  submittingGuid: string | null;
  results: RankedSeriesPackResult[];
  onQueryChange: (value: string) => void;
  onSearchSubmit: () => void;
  onDownloadPack: (pack: RankedSeriesPackResult) => void;
}

export function SeriesPackSearchStep({
  searchQuery,
  searching,
  hasSearched,
  searchError,
  submitError,
  submittingGuid,
  results,
  onQueryChange,
  onSearchSubmit,
  onDownloadPack,
}: SeriesPackSearchStepProps) {
  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSearchSubmit();
        }}
        className="flex gap-2"
      >
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Custom series pack search query..."
          className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100"
        />
        <button
          type="submit"
          disabled={searching}
          className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 disabled:opacity-50"
        >
          {searching ? 'Searching…' : 'Search'}
        </button>
      </form>

      {searchError && (
        <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-4 py-2.5 text-sm text-red-700 dark:text-red-300">
          {searchError}
        </div>
      )}

      {submitError && (
        <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-4 py-2.5 text-sm text-red-700 dark:text-red-300">
          {submitError}
        </div>
      )}

      {searching ? (
        <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
          Searching indexers for series packs…
        </div>
      ) : hasSearched && results.length === 0 ? (
        <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
          No series pack releases found. Try adjusting the search query above.
        </div>
      ) : (
        <div className="space-y-2">
          {results.map((pack) => {
            const key = getSeriesPackKey(pack);
            const busy = submittingGuid === key;
            return (
              <div
                key={key}
                className="rounded-xl border border-gray-200 dark:border-gray-700 p-3.5 flex flex-col sm:flex-row sm:items-center gap-3 hover:border-indigo-300 dark:hover:border-indigo-700 transition-colors"
              >
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="font-medium text-sm text-gray-900 dark:text-gray-100 break-words">
                    {pack.title}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                    <span className="font-medium text-gray-700 dark:text-gray-300">{pack.indexer}</span>
                    <span>•</span>
                    <span>{formatBytes(pack.size)}</span>
                    {pack.format && (
                      <>
                        <span>•</span>
                        <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 font-mono">
                          {pack.format}
                        </span>
                      </>
                    )}
                    {pack.seeders !== undefined && (
                      <>
                        <span>•</span>
                        <span>{pack.seeders} seeders</span>
                      </>
                    )}
                    {pack.detectedRange && (
                      <span className="px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-medium">
                        Books {pack.detectedRange.start}–{pack.detectedRange.end}
                      </span>
                    )}
                    {!pack.detectedRange && pack.isLikelyPack && (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 font-medium">
                        Series Pack
                      </span>
                    )}
                  </div>
                  {pack.estimatedCoverageNote && (
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {pack.estimatedCoverageNote}
                    </p>
                  )}
                </div>
                <button
                  onClick={() => onDownloadPack(pack)}
                  disabled={!!submittingGuid}
                  className="shrink-0 px-3.5 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
                >
                  {busy ? 'Starting…' : 'Download Pack'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

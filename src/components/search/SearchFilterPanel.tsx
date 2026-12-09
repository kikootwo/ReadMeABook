/**
 * Component: Search Filter Panel (title / author / narrator)
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useRef, useState } from 'react';
import { Input } from '@/components/ui/Input';
import {
  readSearchFilters,
  SEARCH_FILTER_MAX_LENGTH,
  SEARCH_FILTER_NAMES,
  type SearchFilterName,
  type SearchFilters,
} from '@/lib/utils/search-filters';

const LABELS: Record<SearchFilterName, string> = { title: 'Title', author: 'Author', narrator: 'Narrator' };
const PANEL_ID = 'search-filter-panel';
/** Longest value shown in full on the collapsed toggle */
const SUMMARY_VALUE_CHARS = 24;

const shorten = (value: string) =>
  value.length > SUMMARY_VALUE_CHARS ? `${value.slice(0, SUMMARY_VALUE_CHARS).trimEnd()}…` : value;

interface SearchFilterPanelProps {
  value: SearchFilters;
  onChange: (value: SearchFilters) => void;
}

/** "Filters" disclosure, collapsed unless a filter already has a value when it mounts; names the set filters while collapsed */
export function SearchFilterPanel({ value, onChange }: SearchFilterPanelProps) {
  const set = readSearchFilters((name) => value[name]);
  const setNames = SEARCH_FILTER_NAMES.filter((name) => set[name]);
  const active = setNames.length > 0;
  const [open, setOpen] = useState(active);
  const titleRef = useRef<HTMLInputElement>(null);
  const showSummary = !open && active;

  const clear = () => {
    onChange({});
    // The button unmounts as the filters clear; keep keyboard focus in the panel
    titleRef.current?.focus();
  };

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-controls={PANEL_ID}
        aria-label={
          showSummary
            ? `Filters, ${setNames.length} active: ${setNames.map((name) => `${name} ${set[name]}`).join(', ')}`
            : undefined
        }
        className="-ml-2 inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm font-medium text-gray-700 hover:bg-gray-100/70 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-white/[0.05] dark:hover:text-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 transition-colors"
      >
        <svg
          className={`h-4 w-4 flex-shrink-0 transition-transform duration-200 ease-out ${open ? 'rotate-90' : ''}`}
          fill="currentColor"
          viewBox="0 0 20 20"
          aria-hidden="true"
        >
          <path fillRule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clipRule="evenodd" />
        </svg>
        <span>
          Filters
          {showSummary && (
            <span className="text-blue-600 dark:text-blue-400">
              {' · '}
              {setNames.map((name) => `${name} "${shorten(set[name] ?? '')}"`).join(', ')}
            </span>
          )}
        </span>
      </button>

      <div id={PANEL_ID} hidden={!open} className="mt-2">
        <div className="grid gap-3 sm:grid-cols-3">
          {SEARCH_FILTER_NAMES.map((name) => (
            <Input
              key={name}
              ref={name === 'title' ? titleRef : undefined}
              id={`search-filter-${name}`}
              label={LABELS[name]}
              value={value[name] ?? ''}
              onChange={(e) => onChange({ ...value, [name]: e.target.value })}
              maxLength={SEARCH_FILTER_MAX_LENGTH}
              autoComplete="off"
            />
          ))}
        </div>
        {active && (
          <button
            type="button"
            onClick={clear}
            className="mt-1 -ml-2 min-h-11 rounded-md px-2 text-sm text-blue-600 hover:underline dark:text-blue-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
          >
            Clear filters
          </button>
        )}
        <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
          Audible applies these filters, so matches can be loose.
        </p>
      </div>
    </div>
  );
}

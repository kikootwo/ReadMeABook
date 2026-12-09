/**
 * Component: Search Filter Panel (title / author / narrator)
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useState } from 'react';
import { Input } from '@/components/ui/Input';
import { hasSearchFilters, SEARCH_FILTER_NAMES, type SearchFilterName, type SearchFilters } from '@/lib/utils/search-filters';

const LABELS: Record<SearchFilterName, string> = { title: 'Title', author: 'Author', narrator: 'Narrator' };
const PANEL_ID = 'search-filter-panel';

interface SearchFilterPanelProps {
  value: SearchFilters;
  onChange: (value: SearchFilters) => void;
}

/** "Filters" disclosure, collapsed unless a filter already has a value when it mounts */
export function SearchFilterPanel({ value, onChange }: SearchFilterPanelProps) {
  const active = hasSearchFilters(value);
  const [open, setOpen] = useState(active);

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-controls={PANEL_ID}
        className="-ml-2 inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-gray-600 hover:bg-gray-100/70 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-white/[0.05] dark:hover:text-gray-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 transition-colors"
      >
        <svg
          className={`h-3 w-3 transition-transform duration-200 ease-out ${open ? 'rotate-90' : ''}`}
          fill="currentColor"
          viewBox="0 0 20 20"
          aria-hidden="true"
        >
          <path fillRule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clipRule="evenodd" />
        </svg>
        Filters
      </button>

      <div id={PANEL_ID} hidden={!open} className="mt-2">
        <div className="grid gap-3 sm:grid-cols-3">
          {SEARCH_FILTER_NAMES.map((name) => (
            <Input
              key={name}
              id={`search-filter-${name}`}
              label={LABELS[name]}
              value={value[name] ?? ''}
              onChange={(e) => onChange({ ...value, [name]: e.target.value })}
              autoComplete="off"
            />
          ))}
        </div>
        {active && (
          <button
            type="button"
            onClick={() => onChange({})}
            className="mt-1 -ml-2 min-h-11 rounded-md px-2 text-sm text-blue-600 hover:underline dark:text-blue-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
          >
            Clear filters
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Component: Search Field Filters
 * Documentation: documentation/frontend/components.md
 */

'use client';

import { useState } from 'react';
import { Input } from '@/components/ui/Input';
import { SEARCH_FIELD_NAMES, SearchFieldName, SearchFields } from '@/lib/utils/search-fields';

const LABELS: Record<SearchFieldName, string> = {
  title: 'Title',
  author: 'Author',
  narrator: 'Narrator',
};

interface SearchFiltersProps {
  value: SearchFields;
  onChange: (value: SearchFields) => void;
}

export function SearchFilters({ value, onChange }: SearchFiltersProps) {
  const [open, setOpen] = useState(false);
  const activeCount = SEARCH_FIELD_NAMES.filter((name) => value[name]?.trim()).length;

  return (
    <div className="mt-3 space-y-3">
      <div className="flex items-center gap-4">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          aria-controls="search-filters"
          className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:text-blue-600 dark:hover:text-blue-400"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 5h18M6 12h12M10 19h4" />
          </svg>
          Filters{' '}
          {activeCount > 0 && (
            <span className="rounded-full bg-blue-600 px-2 py-0.5 text-xs font-semibold text-white">
              {activeCount}
              <span className="sr-only"> active</span>
            </span>
          )}
        </button>
        {activeCount > 0 && (
          <button
            type="button"
            onClick={() => onChange({})}
            className="min-h-11 text-sm text-blue-600 dark:text-blue-400 hover:underline"
          >
            Clear filters
          </button>
        )}
      </div>

      <div id="search-filters" hidden={!open}>
        <div className="grid gap-3 sm:grid-cols-3">
          {SEARCH_FIELD_NAMES.map((name) => (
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
      </div>
    </div>
  );
}

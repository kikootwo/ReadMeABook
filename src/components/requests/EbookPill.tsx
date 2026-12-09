/**
 * Component: Ebook, Explicit and Access request Pills
 * Documentation: documentation/frontend/components.md
 */

import React from 'react';

/** The orange Ebook pill on request cards (My Requests, Profile, dashboard approval cards) */
export function EbookPill() {
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full whitespace-nowrap flex-shrink-0"
      style={{ backgroundColor: '#f16f1920', color: '#f16f19' }}
    >
      <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
        <path d="M9 4.804A7.968 7.968 0 005.5 4c-1.255 0-2.443.29-3.5.804v10A7.969 7.969 0 015.5 14c1.669 0 3.218.51 4.5 1.385A7.962 7.962 0 0114.5 14c1.255 0 2.443.29 3.5.804v-10A7.968 7.968 0 0014.5 4c-1.255 0-2.443.29-3.5.804V12a1 1 0 11-2 0V4.804z" />
      </svg>
      Ebook
    </span>
  );
}

/** The rose Explicit pill (#542): requests table and dashboard approval cards */
export function ExplicitPill() {
  return (
    <span className="inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-full whitespace-nowrap flex-shrink-0 bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-200">
      Explicit
    </span>
  );
}

/** The teal Access request pill: a request for a book already in the library (approval adds access, no download) */
export function AccessRequestPill() {
  return (
    <span className="inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-full whitespace-nowrap flex-shrink-0 bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-200">
      Access request
    </span>
  );
}

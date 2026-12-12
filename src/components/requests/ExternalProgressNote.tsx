/**
 * Component: External Progress Note
 * Documentation: documentation/backend/services/api-tokens.md
 *
 * The line a request card shows when another app is filling the request and reported what it is doing
 * (PUT /api/admin/requests/:id/external-progress): "SoulSync: Downloading".
 */

'use client';

import React from 'react';
import {
  EXTERNAL_PROGRESS_HIDDEN_STATUSES,
  EXTERNAL_PROGRESS_LABELS,
  readExternalProgress,
  type ExternalProgress,
} from '@/lib/constants/external-progress';

/** What the card shows for this request, or null: nothing reported, or the request is finished. */
export function shownExternalProgress(status: string, value: unknown): ExternalProgress | null {
  if (EXTERNAL_PROGRESS_HIDDEN_STATUSES.includes(status)) return null;
  return readExternalProgress(value);
}

export function ExternalProgressNote({ progress }: { progress: ExternalProgress }) {
  const label = EXTERNAL_PROGRESS_LABELS[progress.state];
  return (
    <span
      className="text-xs text-gray-500 dark:text-gray-400"
      title={progress.message || undefined}
      data-testid="external-progress"
    >
      {progress.source}: {label}
      {progress.message ? ` (${progress.message})` : ''}
    </span>
  );
}

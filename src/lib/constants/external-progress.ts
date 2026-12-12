/**
 * Component: External Progress Constants
 * Documentation: documentation/backend/services/api-tokens.md
 *
 * The states an outside fulfiller may report on a request (PUT /api/admin/requests/:id/external-progress),
 * their words on the request card, and the statuses the card shows them for.
 */

/** What an outside fulfiller is doing with the request, in the order it usually goes. */
export const EXTERNAL_PROGRESS_STATES = [
  'queued',
  'searching',
  'downloading',
  'importing',
  'imported',
  'failed',
] as const;

export type ExternalProgressState = (typeof EXTERNAL_PROGRESS_STATES)[number];

/** Longest source name ("SoulSync") and message stored. */
export const EXTERNAL_PROGRESS_SOURCE_MAX = 40;
export const EXTERNAL_PROGRESS_MESSAGE_MAX = 200;

/** The stored shape (Request.externalProgress). */
export interface ExternalProgress {
  source: string;
  state: ExternalProgressState;
  message: string | null;
  updatedAt: string;
}

/** The card's words for each state. */
export const EXTERNAL_PROGRESS_LABELS: Record<ExternalProgressState, string> = {
  queued: 'Queued',
  searching: 'Searching',
  downloading: 'Downloading',
  importing: 'Importing',
  imported: 'Imported, waiting for the library scan',
  failed: 'Not found yet, will keep looking',
};

/** A finished request says what RMAB knows; the outside progress is shown only before that. */
export const EXTERNAL_PROGRESS_HIDDEN_STATUSES: readonly string[] = ['available', 'cancelled', 'denied'];

/** The stored value when it has the stored shape, else null (a bad row never breaks a card). */
export function readExternalProgress(value: unknown): ExternalProgress | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.source !== 'string' || typeof v.updatedAt !== 'string') return null;
  if (!(EXTERNAL_PROGRESS_STATES as readonly string[]).includes(v.state as string)) return null;
  return {
    source: v.source,
    state: v.state as ExternalProgressState,
    message: typeof v.message === 'string' ? v.message : null,
    updatedAt: v.updatedAt,
  };
}

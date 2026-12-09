/**
 * Component: Delete Request confirm text and result toast (admin requests table)
 * Documentation: documentation/admin-features/request-deletion.md
 */

import React from 'react';
import { ACCESS_REQUEST_KEPT_REASON } from '@/lib/constants/access-request';

/** An access request's delete removes the row only (the book was already in the library); other requests: today's text */
export function DeleteRequestMessage({ title, accessRequest }: { title: string; accessRequest?: boolean }) {
  if (accessRequest) {
    return (
      <div>
        <p className="mb-3">Delete the access request for &quot;{title}&quot;?</p>
        <p>This removes the access request only. The book stays in the library.</p>
      </div>
    );
  }
  return (
    <div>
      <p className="mb-3">
        This will delete the request for &quot;{title}&quot; and:
      </p>
      <ul className="list-disc list-inside space-y-1 text-sm">
        <li>Remove the request (allowing it to be re-requested)</li>
        <li>Delete files from the media directory</li>
        <li>Keep torrent seeding if time remaining</li>
      </ul>
      <p className="mt-3 font-semibold">Are you sure?</p>
    </div>
  );
}

interface DeleteAnswer {
  message?: string;
  details?: { filesKeptReason?: string; folderKept?: boolean };
}

/**
 * The toast after a single delete, from the server's answer alone (never the row's flag): the access request answer (row
 * only, by design) is its own success line; another kept-files reason or a kept folder (#526): 10 s warning; else success.
 */
export function deleteResultToast(answer: DeleteAnswer | null | undefined): { kind: 'success' | 'warning'; text: string } {
  const reason = answer?.details?.filesKeptReason;
  if (reason === ACCESS_REQUEST_KEPT_REASON) return { kind: 'success', text: 'Access request deleted. The book stays in the library.' };
  if (reason) return { kind: 'warning', text: `Request deleted; files kept: ${reason}` };
  // The audio went; the book folder stays with what it still holds (#526)
  if (answer?.details?.folderKept) return { kind: 'warning', text: answer.message ?? 'Request deleted' };
  return { kind: 'success', text: 'Request deleted successfully' };
}

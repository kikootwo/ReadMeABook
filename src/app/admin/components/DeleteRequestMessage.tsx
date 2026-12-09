/**
 * Component: Delete Request confirm text (admin requests table)
 * Documentation: documentation/admin-features/request-deletion.md
 */

import React from 'react';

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

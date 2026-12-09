/**
 * Component: Access request constants (#624)
 * Documentation: documentation/features/requester-tags.md
 */

/** The answer of select-torrent and interactive search for an access request (409, any status, any role). */
export const ACCESS_REQUEST_NO_RELEASE = {
  error: 'AccessRequest',
  message: 'This request asks for access to a book already in the library: there is nothing to download.',
} as const;

/** filesKeptReason of an access request's delete (row only): the admin table's toast recognises it. */
export const ACCESS_REQUEST_KEPT_REASON = 'it is an access request: the book stays in the library';

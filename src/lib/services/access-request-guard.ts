/**
 * Component: Access request guard for search, download and import routes (#624)
 * Documentation: documentation/admin-features/request-approval.md
 *
 * Every route that starts a search, a download or an import for an existing request refuses an
 * access request (409 AccessRequest, any status, any role) before it writes or queues anything.
 * The flag is matched in the query's `where`, never read from a row, so a read that leaves the
 * column out (the client's global omit, src/lib/db.ts) cannot let an access request through.
 */

import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { ACCESS_REQUEST_NO_RELEASE } from '@/lib/constants/access-request';

/** True when the request is an access request (a book already in the library). */
export async function isAccessRequest(requestId: string): Promise<boolean> {
  return ((await prisma.request.count({ where: { id: requestId, accessRequest: true } })) ?? 0) > 0;
}

/** The 409 for an access request, or null when the request may be searched, downloaded or imported. */
export async function refuseAccessRequest(requestId: string): Promise<NextResponse | null> {
  return (await isAccessRequest(requestId)) ? NextResponse.json(ACCESS_REQUEST_NO_RELEASE, { status: 409 }) : null;
}

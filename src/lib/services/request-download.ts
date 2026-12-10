/**
 * Component: Request File Download (checks and headers)
 * Documentation: documentation/backend/services/auth.md
 *
 * Every check of GET/HEAD /api/requests/[id]/download, in order, and the response headers.
 * Opens no file: the body is opened only by the caller, through `openBody`, once the headers
 * are known to be sendable.
 */

import { prisma } from '@/lib/db';
import { verifyDownloadToken } from '@/lib/utils/jwt';
import { getSessionRefusal } from '@/lib/services/auth/local-account-status';
import { resolveDownloadAccess } from '@/lib/utils/permissions';
import { RMABLogger } from '@/lib/utils/logger';
import { attachmentDisposition, RESERVED_FILENAME_CHARS } from '@/lib/utils/content-disposition';
import { AUDIO_EXTENSIONS, EBOOK_EXTENSIONS } from '@/lib/constants/audio-formats';
import { COMPLETED_STATUSES } from '@/lib/constants/request-statuses';
import { streamFile, streamZip } from '@/lib/services/request-download-stream';
import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';

const logger = RMABLogger.create('API.Download');

function sanitizeFilename(name: string): string {
  return name
    .replace(RESERVED_FILENAME_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** A failed check: the status and JSON body to answer with */
export interface DownloadRefusal {
  status: number;
  body: { error: string; message: string };
}

/** A download that passed every check: its headers (lowercase names), and how to open its body */
export interface PreparedDownload {
  headers: Record<string, string>;
  /** One file: the byte count sent as Content-Length (the body is read up to it). A zip: null */
  size: number | null;
  openBody: () => Readable;
}

const refuse = (status: number, error: string, message: string): DownloadRefusal => ({ status, body: { error, message } });

/** True when prepareDownload refused the download */
export function isDownloadRefusal(result: DownloadRefusal | PreparedDownload): result is DownloadRefusal {
  return 'status' in result;
}

/**
 * Runs every check and builds the headers; a refusal if a check fails. Opens no file.
 * `token` is the link's `token` query value (null or '' when missing).
 */
export async function prepareDownload(id: string, token: string | null): Promise<DownloadRefusal | PreparedDownload> {
  if (!token) {
    return refuse(401, 'Unauthorized', 'Missing download token');
  }

  const payload = verifyDownloadToken(token);
  if (!payload) {
    return refuse(401, 'Unauthorized', 'Invalid or expired download token');
  }

  if (payload.requestId !== id) {
    return refuse(401, 'Unauthorized', 'Token does not match request');
  }

  // The link acts for its account: apply the session rule and the download permission the issuer checked
  const account = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: {
      role: true,
      downloadAccess: true,
      deletedAt: true,
      registrationStatus: true,
      sessionsInvalidatedAt: true,
    },
  });

  const refusal = getSessionRefusal(account, payload.iat);
  if (!account || refusal) {
    logger.warn('Download link refused for account', { userId: payload.sub, reason: refusal });
    return refuse(401, 'Unauthorized', 'Invalid or expired download token');
  }

  if (!(await resolveDownloadAccess(account.role, account.downloadAccess))) {
    logger.warn('Download link refused: account has no download access', { userId: payload.sub });
    return refuse(403, 'Forbidden', 'You do not have download access');
  }

  const requestRecord = await prisma.request.findFirst({
    where: { id, deletedAt: null },
    include: { audiobook: true },
  });

  if (!requestRecord) {
    return refuse(404, 'NotFound', 'Request not found');
  }

  if (!COMPLETED_STATUSES.includes(requestRecord.status as typeof COMPLETED_STATUSES[number])) {
    return refuse(400, 'BadRequest', 'Request is not yet completed');
  }

  if (!requestRecord.audiobook?.filePath) {
    return refuse(404, 'NotFound', 'No file path available for this request');
  }

  const resolvedDir = path.resolve(requestRecord.audiobook.filePath);

  if (!fs.existsSync(resolvedDir)) {
    logger.error('Download directory does not exist', { path: resolvedDir });
    return refuse(404, 'NotFound', 'File directory not found on disk');
  }

  const requestType = requestRecord.type || 'audiobook';
  const allowedExtensions: readonly string[] = requestType === 'ebook' ? EBOOK_EXTENSIONS : AUDIO_EXTENSIONS;

  const allEntries = fs.readdirSync(resolvedDir);
  const matchingFiles = allEntries
    .filter(name => allowedExtensions.includes(path.extname(name).toLowerCase()))
    .map(name => path.join(resolvedDir, name));

  if (matchingFiles.length === 0) {
    return refuse(404, 'NotFound', 'No matching files found in directory');
  }

  const sanitizedTitle = sanitizeFilename(requestRecord.audiobook.title || 'download');

  if (matchingFiles.length === 1) {
    const filePath = matchingFiles[0];
    const ext = path.extname(filePath);
    const stat = fs.statSync(filePath);

    return {
      headers: toHeaderRecord({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': attachmentDisposition(sanitizedTitle, ext),
        'Content-Length': String(stat.size),
      }),
      size: stat.size,
      openBody: () => streamFile(id, filePath, stat.size),
    };
  }

  // Multiple files: a zip built as the client reads it
  return {
    headers: toHeaderRecord({
      'Content-Type': 'application/zip',
      'Content-Disposition': attachmentDisposition(sanitizedTitle, '.zip'),
    }),
    size: null,
    openBody: () => streamZip(id, matchingFiles),
  };
}

/**
 * Through `Headers`, as the App route built them: a value Headers refuses throws here, before any
 * file is opened, and the names come out lowercase and sorted, the order Next wrote them in.
 */
function toHeaderRecord(init: Record<string, string>): Record<string, string> {
  return Object.fromEntries(new Headers(init));
}

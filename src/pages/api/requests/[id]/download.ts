/**
 * Component: Request File Download Endpoint (Pages API route)
 * Documentation: documentation/backend/services/auth.md
 *
 * GET/HEAD /api/requests/[id]/download?token=<JWT>: token-authenticated file download, no session
 * cookie. A Pages API route writes straight to the Node response, so Content-Length reaches the
 * client (Next 16.4.5 and later strip it from App route responses). The checks and headers live in
 * request-download.ts, the body streams in request-download-stream.ts.
 */

import http from 'http';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { Readable } from 'stream';
import { RMABLogger } from '@/lib/utils/logger';
import { isDownloadRefusal, prepareDownload } from '@/lib/services/request-download';

const logger = RMABLogger.create('API.Download');

export const config = {
  api: {
    // No request body is read
    bodyParser: false,
    // Security setting: with a limit, Next logs "API response for <req.url> exceeds 4MB" for a
    // large download, and req.url holds the download token. Do not remove.
    responseLimit: false,
  },
};

/** What an App route answered to other methods, kept as it was: no check runs and no body is sent */
function answerOtherMethod(method: string, res: NextApiResponse) {
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('allow', 'GET, HEAD, OPTIONS');
  } else if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    res.statusCode = 405;
  } else {
    res.statusCode = 400;
  }
  res.end();
}

function sendJson(res: NextApiResponse, status: number, body: { error: string; message: string }) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

const firstValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** True once the client has left: nothing more is opened or written for it */
const clientGone = (req: NextApiRequest, res: NextApiResponse) => req.destroyed || res.destroyed;

/**
 * Closes the response of a client that left. end() after destroy() sends nothing; it marks the
 * response finished, since outside production Next warns about a handler that sent nothing, with
 * req.url, which holds the token. Only for a response whose head was never written: once
 * strictContentLength is set and fewer bytes than announced went out, end() after destroy() throws
 */
function endForGoneClient(res: NextApiResponse) {
  res.destroy();
  res.end();
}

/** Resolves true once the file is open, false if the stream closed first; rejects on an open error */
function whenOpen(source: Readable): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => () => {
      source.off('ready', onReady).off('error', onError).off('close', onClose);
      finish();
    };
    const onReady = settle(() => resolve(true));
    const onClose = settle(() => resolve(false));
    const onError = (error: Error) => settle(() => reject(error))();
    source.once('ready', onReady).once('error', onError).once('close', onClose);
  });
}

/**
 * Sends one open file and ends the response only when exactly `size` bytes went out. The read
 * stops at `size`, so a file that grew sends no extra byte; one that shrank destroys the response,
 * so the client sees a broken transfer. The response is never ended by pipe: with
 * strictContentLength, a mismatched end() or write() throws, and from pipe's listener that would
 * be an uncaught exception.
 */
function sendFile(source: Readable, size: number, headers: Record<string, string>, res: NextApiResponse, requestId: string) {
  let sent = 0;
  // Added before pipe's own listener, so it runs first for each chunk: a chunk past `size` (not
  // expected, the read is bounded) destroys the response before pipe writes it, and a write to a
  // destroyed response is dropped without a throw
  source.on('data', (chunk: Buffer) => {
    sent += chunk.length;
    if (sent <= size || res.destroyed) return;
    logger.error('File read past its announced size', { requestId, sent, size });
    res.destroy();
    source.destroy();
  });
  // Without a listener a stream error would crash the process; the stream already logged it
  source.on('error', () => res.destroy());
  source.on('end', () => {
    if (res.destroyed) return;
    if (sent === size) return void res.end();
    logger.error('File ended before its announced size', { requestId, sent, size });
    res.destroy();
  });
  res.strictContentLength = true;
  res.writeHead(200, headers);
  source.pipe(res, { end: false });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const method = req.method ?? '';
  if (method !== 'GET' && method !== 'HEAD') return answerOtherMethod(method, res);

  // Next puts the path segment over any `id` query value; the first `token` wins if it repeats
  const id = firstValue(req.query.id) ?? '';
  const token = firstValue(req.query.token) ?? null;

  let body: Readable | null = null;
  try {
    const prepared = await prepareDownload(id, token);
    if (isDownloadRefusal(prepared)) return sendJson(res, prepared.status, prepared.body);

    // Every header must be sendable before any file is opened
    for (const [name, value] of Object.entries(prepared.headers)) {
      http.validateHeaderName(name);
      http.validateHeaderValue(name, value);
    }

    // HEAD, or an empty file: the head is the whole answer, no file is opened
    if (method === 'HEAD' || prepared.size === 0) {
      res.writeHead(200, prepared.headers);
      res.end();
      return;
    }

    // The client left during the checks: open nothing
    if (clientGone(req, res)) return endForGoneClient(res);

    // Opened inside the try: a zip whose file is gone throws here and gets the 500 below
    const source = prepared.openBody();
    body = source;
    // A cancel destroys the source without an error, so it is not logged as one
    res.once('close', () => {
      if (!res.writableFinished) source.destroy();
    });

    if (prepared.size === null) {
      // A zip: the head goes out at once. The stream already logged any error
      source.on('error', () => res.destroy());
      res.writeHead(200, prepared.headers);
      source.pipe(res);
      return;
    }

    // One file: the head goes out once the file is open, so a file that cannot be opened gets
    // the 500 below. The client may leave while it opens
    if (!(await whenOpen(source)) || clientGone(req, res)) {
      source.destroy();
      return endForGoneClient(res);
    }
    sendFile(source, prepared.size, prepared.headers, res, id);
  } catch (error) {
    body?.destroy();
    // Mid-response: the stream already logged its failure, so only cut the connection
    if (res.headersSent) {
      res.destroy();
      return;
    }
    logger.error('Download failed', { error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'DownloadError', message: 'Failed to serve file' });
  }
}

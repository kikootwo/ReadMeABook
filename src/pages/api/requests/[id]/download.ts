/**
 * Component: Request File Download Endpoint (Pages API route)
 * Documentation: documentation/backend/services/auth.md
 *
 * GET/HEAD /api/requests/[id]/download?token=<JWT>: token-authenticated file download, no session
 * cookie. A Pages API route writes straight to the Node response, so Content-Length reaches the
 * client (Next >= 16.4.5 strips it from App route responses). The checks and headers live in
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
    // Security setting: with a limit, Next logs "API response for <req.url> exceeds 4 MB" for a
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

    if (method === 'HEAD') {
      res.writeHead(200, prepared.headers);
      res.end();
      return;
    }

    // Opened inside the try: a zip whose file is gone throws here and gets the 500 below
    const source = prepared.openBody();
    body = source;
    // Without a listener a stream error would crash the process; the stream already logged it
    source.on('error', () => res.destroy());
    // A cancel destroys the source without an error, so it is not logged as one
    res.once('close', () => {
      if (!res.writableFinished) source.destroy();
    });
    res.writeHead(200, prepared.headers);
    source.pipe(res);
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

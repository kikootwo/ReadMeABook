/**
 * Component: Pages API Route Test Server
 * Documentation: documentation/backend/services/auth.md
 *
 * Runs a Pages API module through Next's real apiResolver inside an http server on 127.0.0.1, so a
 * test sees what Next does around the handler: the res.write/end wrapper, the responseLimit check
 * and the query object. Two clients:
 * - callRoute: a fetch Response (status, headers, arrayBuffer, body.getReader);
 * - rawRequest: the bytes on the socket, for anything about framing (fetch hides it and decompresses).
 * `exchanges` lists the server's req/res of each request and when its handler finished, so a test
 * can wait for what the server saw instead of sleeping.
 *
 * If a later Next moves this private apiResolver path, the import fails loudly; the fallback is to
 * call the handler directly under the same server.
 */

import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import { afterAll } from 'vitest';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';

export type PagesApiModule = {
  default: (req: never, res: never) => unknown;
  config?: unknown;
};

export interface RawResponse {
  status: number;
  /** The status line and header lines as sent, without the blank line that ends them */
  head: string;
  /** Header lines in the order sent; names as written on the wire */
  headers: Array<[string, string]>;
  /** The payload: the bytes after the head, with chunked framing removed if it was used */
  body: Buffer;
  /** The bytes after the head exactly as sent */
  rawBody: Buffer;
  /** Milliseconds from sending the request to the end of the head */
  headAt: number;
  /** Milliseconds from sending the request to the first byte after the head; null if none came */
  firstByteAt: number | null;
  /** Milliseconds from sending the request to the server closing the connection */
  endAt: number;
}

/** The server's side of one request, in arrival order: what the route sees, and when it is done */
export interface ServedExchange {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** Resolves once apiResolver returned: the handler finished and Next ran its checks after it */
  done: Promise<void>;
}

// Captured at import, before tests/setup.ts replaces global fetch with a stub in beforeAll
const realFetch = globalThis.fetch;

/** The query Next builds: the URL's query (a repeated key becomes an array), then the path params over it */
function buildQuery(pattern: RegExp, names: string[], url: URL): Record<string, string | string[]> | null {
  const match = pattern.exec(url.pathname);
  if (!match) return null;
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of url.searchParams) {
    const seen = query[key];
    if (seen === undefined) query[key] = value;
    else query[key] = Array.isArray(seen) ? [...seen, value] : [seen, value];
  }
  names.forEach((name, i) => {
    query[name] = decodeURIComponent(match[i + 1]);
  });
  return query;
}

/** Splits chunked framing; returns the bytes unchanged if they are not valid chunked framing */
function unchunk(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const lineEnd = raw.indexOf('\r\n', at);
    if (lineEnd < 0) return raw;
    const size = parseInt(raw.subarray(at, lineEnd).toString('latin1').split(';')[0], 16);
    if (Number.isNaN(size)) return raw;
    if (size === 0) return Buffer.concat(parts);
    parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
}

/**
 * Serves `page` (a Next page path such as `/api/requests/[id]/download`) from the module `load`
 * returns, loaded per request so the test file's vi.mock calls apply. Call it at the top level or in
 * a describe: the server starts on the first request and closes in afterAll.
 */
export function servePagesApi(page: string, load: () => Promise<PagesApiModule>) {
  const names: string[] = [];
  const pattern = new RegExp(
    '^' +
      page
        .split('/')
        .map((part) => {
          const dynamic = /^\[(\w+)\]$/.exec(part);
          if (!dynamic) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          names.push(dynamic[1]);
          return '([^/]+)';
        })
        .join('/') +
      '$'
  );

  const exchanges: ServedExchange[] = [];
  const server = http.createServer((req, res) => {
    const done = (async () => {
      const query = buildQuery(pattern, names, new URL(req.url ?? '/', 'http://127.0.0.1'));
      if (!query) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const resolverModule = await load();
      // propagateError false and dev false, as in production: apiResolver never rethrows
      await apiResolver(req, res, query, resolverModule, {} as Parameters<typeof apiResolver>[4], false, false, page);
    })().catch(() => res.destroy());
    exchanges.push({ req, res, done });
  });

  let listening: Promise<string> | null = null;
  const origin = () => {
    listening ??= new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
    return listening;
  };

  afterAll(async () => {
    if (!listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** A fetch through the server; `url` is the path and query, e.g. `/api/requests/req-1/download?token=…` */
  async function callRoute(method: string, url: string, headers?: Record<string, string>): Promise<Response> {
    return realFetch(`${await origin()}${url}`, { method, headers });
  }

  /** One request on its own connection (`Connection: close`); resolves once the server closes it */
  async function rawRequest(method: string, url: string, headers: Record<string, string> = {}): Promise<RawResponse> {
    const { port } = new URL(await origin());
    const lines = [`${method} ${url} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: close'];
    for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);

    return new Promise((resolve, reject) => {
      const socket = net.connect(Number(port), '127.0.0.1');
      const chunks: Buffer[] = [];
      let received = 0;
      let headEnd = -1;
      let headAt = 0;
      let firstByteAt: number | null = null;
      let startedAt = 0;
      socket.on('connect', () => {
        startedAt = performance.now();
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      });
      socket.on('data', (chunk: Buffer) => {
        const now = performance.now() - startedAt;
        chunks.push(chunk);
        received += chunk.length;
        if (headEnd < 0) {
          headEnd = Buffer.concat(chunks).indexOf('\r\n\r\n');
          if (headEnd >= 0) headAt = now;
        }
        if (headEnd >= 0 && firstByteAt === null && received > headEnd + 4) firstByteAt = now;
      });
      socket.on('error', reject);
      socket.on('close', () => {
        const endAt = performance.now() - startedAt;
        const all = Buffer.concat(chunks);
        if (headEnd < 0) return reject(new Error(`connection closed before a full head (${all.length} bytes)`));
        const head = all.subarray(0, headEnd).toString('latin1');
        const [statusLine, ...headerLines] = head.split('\r\n');
        const parsed = headerLines.map((line): [string, string] => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon), line.slice(colon + 1).trim()];
        });
        const rawBody = all.subarray(headEnd + 4);
        const chunked = parsed.some(([n, v]) => n.toLowerCase() === 'transfer-encoding' && /chunked/i.test(v));
        resolve({
          status: Number(statusLine.split(' ')[1]),
          head,
          headers: parsed,
          body: chunked ? unchunk(rawBody) : rawBody,
          rawBody,
          headAt,
          firstByteAt,
          endAt,
        });
      });
    });
  }

  return { callRoute, rawRequest, origin, exchanges };
}

/** The value of header `name` (any case) in a raw response; undefined if absent */
export function rawHeader(response: RawResponse, name: string): string | undefined {
  return response.headers.find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];
}

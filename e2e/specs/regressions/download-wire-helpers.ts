/**
 * Component: E2E download-wire helpers (raw HTTP/1.1 client over node:net, header parsing)
 * Documentation: documentation/testing/e2e-harness.md
 *
 * fetch hides the framing (it drops Transfer-Encoding, decompresses, and fills in nothing about
 * when the head arrived), so the download-wire spec talks HTTP/1.1 itself. The request is sent the
 * way a browser sends one: keep-alive, no Connection header. The response is read by its own
 * framing (Content-Length, chunked, or no body for HEAD/204/304), then the socket is closed.
 */

import crypto from 'node:crypto';
import net from 'node:net';

export interface RawResponse {
  /** Status line plus header lines, exactly as received, without the blank line */
  head: string;
  status: number;
  /** Header [name, value] pairs in wire order; names lowercased */
  headers: [string, string][];
  /** Body after de-chunking; empty for HEAD/204/304 */
  body: Buffer;
  /** Body bytes as they came off the socket (chunk framing included) */
  wireBodyBytes: number;
  sha256: string;
  /** Milliseconds after the request was written */
  firstByteAt: number;
  headAt: number;
  lastByteAt: number;
  /** Socket data events that carried body bytes */
  dataEvents: number;
}

/** First value of a header, by lowercase name. */
export const header = (res: RawResponse, name: string) => res.headers.find(([n]) => n === name)?.[1];

/** Every header except the ones that change per request or per connection. */
export function headerMap(res: RawResponse, ignore: string[] = ['date', 'keep-alive']): Record<string, string> {
  return Object.fromEntries(res.headers.filter(([n]) => !ignore.includes(n)));
}

/** Incremental chunked-body decoder: feed() returns true once the terminating chunk is read. */
class ChunkedDecoder {
  private pending: Buffer = Buffer.alloc(0);
  private remaining = -1; // bytes left in the current chunk's data; -1 = expecting a size line
  private done = false;
  readonly parts: Buffer[] = [];

  feed(data: Buffer): boolean {
    this.pending = this.pending.length ? Buffer.concat([this.pending, data]) : data;
    while (!this.done) {
      if (this.remaining < 0) {
        const eol = this.pending.indexOf('\r\n');
        if (eol < 0) return false;
        const size = parseInt(this.pending.subarray(0, eol).toString('latin1').split(';')[0].trim(), 16);
        if (Number.isNaN(size)) throw new Error('bad chunk size line');
        this.pending = this.pending.subarray(eol + 2);
        if (size === 0) {
          this.done = true;
          break;
        }
        this.remaining = size;
      }
      if (this.pending.length === 0) return false;
      const take = Math.min(this.remaining, this.pending.length);
      this.parts.push(this.pending.subarray(0, take));
      this.pending = this.pending.subarray(take);
      this.remaining -= take;
      if (this.remaining > 0) return false;
      // CRLF after the chunk data
      if (this.pending.length < 2) {
        this.remaining = 0;
        return false;
      }
      this.pending = this.pending.subarray(2);
      this.remaining = -1;
    }
    return true;
  }
}

/**
 * One HTTP/1.1 request on a fresh socket. `path` may carry a query; it is never logged here.
 * Rejects on socket error or after `timeoutMs`.
 */
export function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 120_000,
): Promise<RawResponse> {
  const base = new URL(baseUrl);
  const lines = [`${method} ${path} HTTP/1.1`, `Host: ${base.host}`, 'Accept: */*'];
  for (const [name, value] of Object.entries(extraHeaders)) lines.push(`${name}: ${value}`);
  const request = `${lines.join('\r\n')}\r\n\r\n`;

  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(base.port || 80), base.hostname);
    let start = 0;
    let firstByteAt = -1;
    let headAt = -1;
    let lastByteAt = -1;
    let dataEvents = 0;
    let headBuf: Buffer = Buffer.alloc(0);
    let head = '';
    let status = 0;
    let headers: [string, string][] = [];
    let mode: 'none' | 'length' | 'chunked' | 'close' = 'none';
    let expected = 0;
    let wireBodyBytes = 0;
    const plain: Buffer[] = [];
    const chunked = new ChunkedDecoder();
    let settled = false;

    const timer = setTimeout(() => finish(new Error(`no complete response after ${timeoutMs} ms (status ${status || 'none'})`)), timeoutMs);

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) return reject(error);
      const body = mode === 'chunked' ? Buffer.concat(chunked.parts) : Buffer.concat(plain);
      resolve({
        head, status, headers, body, wireBodyBytes,
        sha256: crypto.createHash('sha256').update(body).digest('hex'),
        firstByteAt, headAt, lastByteAt: lastByteAt < 0 ? headAt : lastByteAt, dataEvents,
      });
    }

    function onBody(data: Buffer) {
      if (data.length === 0) return;
      dataEvents++;
      wireBodyBytes += data.length;
      lastByteAt = Date.now() - start;
      if (mode === 'chunked') {
        if (chunked.feed(data)) finish();
      } else {
        plain.push(data);
        if (mode === 'length' && wireBodyBytes >= expected) finish();
      }
    }

    socket.on('connect', () => {
      start = Date.now();
      socket.write(request);
    });
    socket.on('data', (data: Buffer) => {
      if (firstByteAt < 0) firstByteAt = Date.now() - start;
      if (headAt >= 0) return onBody(data);
      headBuf = Buffer.concat([headBuf, data]);
      const end = headBuf.indexOf('\r\n\r\n');
      if (end < 0) return;
      headAt = Date.now() - start;
      head = headBuf.subarray(0, end).toString('latin1');
      const [statusLine, ...headerLines] = head.split('\r\n');
      status = Number(statusLine.split(' ')[1]);
      headers = headerLines.map((line) => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()] as [string, string];
      });
      const te = headers.find(([n]) => n === 'transfer-encoding')?.[1];
      const cl = headers.find(([n]) => n === 'content-length')?.[1];
      if (method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200)) mode = 'none';
      else if (te && /chunked/i.test(te)) mode = 'chunked';
      else if (cl !== undefined) {
        mode = 'length';
        expected = Number(cl);
      } else mode = 'close';
      if (mode === 'none' || (mode === 'length' && expected === 0)) {
        // Anything after the head on a bodiless response is a framing fault: count it
        const extra = headBuf.subarray(end + 4);
        wireBodyBytes += extra.length;
        if (extra.length) plain.push(extra);
        return finish();
      }
      onBody(headBuf.subarray(end + 4));
    });
    socket.on('end', () => {
      if (mode === 'close' || headAt < 0) finish(headAt < 0 ? new Error('socket closed before the response head') : undefined);
      else finish(new Error(`socket closed mid-body (${mode}, ${wireBodyBytes} bytes)`));
    });
    socket.on('error', (error) => finish(error));
  });
}

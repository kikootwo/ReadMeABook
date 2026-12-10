/**
 * Component: Download Route Test File Tracking
 * Documentation: documentation/backend/services/auth.md
 *
 * Wraps fs.open, fs.read and fs.close, which every fs.ReadStream calls, to count the files a route
 * opens under one folder and the bytes it reads from them, and to make an open or a read fail, or
 * to act just before a file is opened (after the route's checks ran), holding the open if needed.
 * readPast reads a response body until it has passed a byte count, with a time limit.
 */

import fs from 'fs';
import path from 'path';
import { vi } from 'vitest';

type Callback = (...args: unknown[]) => void;
type FsFn = (...args: unknown[]) => unknown;
const mutableFs = fs as unknown as Record<'open' | 'read' | 'close', FsFn>;
const realFs = { open: mutableFs.open, read: mutableFs.read, close: mutableFs.close };
const realCreateReadStream = fs.createReadStream;

/** What the tracked folder saw; reset by trackFiles */
export const files = {
  openFds: new Set<number>(),
  bytesRead: 0,
  /** Once this many bytes are read, reads fail with EIO */
  failReadsAfter: null as number | null,
  /** Every open fails with this error */
  failOpen: null as Error | null,
  /** Runs once, right before the next open; if it returns a promise, the open waits for it */
  beforeOpen: null as (() => void | Promise<unknown>) | null,
};

/** Tracks every file opened under `dir` until untrackFiles */
export function trackFiles(dir: string) {
  files.openFds.clear();
  files.bytesRead = 0;
  files.failReadsAfter = null;
  files.failOpen = null;
  files.beforeOpen = null;

  mutableFs.open = function (this: unknown, file: unknown, ...rest: unknown[]) {
    const cb = rest[rest.length - 1];
    if (typeof file === 'string' && path.resolve(file).startsWith(dir) && typeof cb === 'function') {
      const before = files.beforeOpen;
      files.beforeOpen = null;
      const held = before?.();
      const open = () => {
        if (files.failOpen) return void process.nextTick(cb as Callback, files.failOpen);
        rest[rest.length - 1] = (err: unknown, fd: number) => {
          if (!err) files.openFds.add(fd);
          (cb as Callback)(err, fd);
        };
        realFs.open.call(fs, file, ...rest);
      };
      if (held instanceof Promise) void held.then(open, open);
      else open();
      return undefined;
    }
    return realFs.open.call(fs, file, ...rest);
  };
  mutableFs.read = function (this: unknown, fd: unknown, ...rest: unknown[]) {
    const cb = rest[rest.length - 1];
    if (typeof fd === 'number' && files.openFds.has(fd) && typeof cb === 'function') {
      if (files.failReadsAfter !== null && files.bytesRead >= files.failReadsAfter) {
        const err = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' });
        process.nextTick(cb as Callback, err);
        return undefined;
      }
      rest[rest.length - 1] = (err: unknown, n: number, buf: unknown) => {
        if (!err) files.bytesRead += n;
        (cb as Callback)(err, n, buf);
      };
    }
    return realFs.read.call(fs, fd, ...rest);
  };
  mutableFs.close = function (this: unknown, fd: unknown, ...rest: unknown[]) {
    if (typeof fd === 'number') files.openFds.delete(fd);
    return realFs.close.call(fs, fd, ...rest);
  };
}

export function untrackFiles() {
  Object.assign(mutableFs, realFs);
}

/**
 * Reads until more than `bytes` have arrived or the body ends; resolves with the bytes read, or
 * 'timeout' if that takes longer than `ms` (the pending read is left for the test's cancel)
 */
export async function readPast(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  bytes: number,
  ms: number
): Promise<number | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const read = (async () => {
    let received = 0;
    while (received <= bytes) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    return received;
  })();
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Records every read stream the route creates, so a test can check it was destroyed */
export function recordStreams(): fs.ReadStream[] {
  const created: fs.ReadStream[] = [];
  vi.spyOn(fs, 'createReadStream').mockImplementation(((...args: Parameters<typeof fs.createReadStream>) => {
    const stream = realCreateReadStream.apply(fs, args);
    created.push(stream);
    return stream;
  }) as typeof fs.createReadStream);
  return created;
}

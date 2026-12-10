/**
 * Component: src/pages Guard Test (API route files only)
 * Documentation: documentation/backend/services/auth.md
 */

import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const PAGES_DIR = path.resolve(__dirname, '../../src/pages');

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [path.relative(PAGES_DIR, full).split(path.sep).join('/')];
  });
}

/** An API route file: under api/, a .ts module, not a test, no `_` file such as _app or _middleware */
const isApiRouteFile = (file: string) =>
  file.startsWith('api/') &&
  file.endsWith('.ts') &&
  !/\.(test|spec)\.ts$/.test(file) &&
  !file.split('/').some((part) => part.startsWith('_'));

describe('src/pages', () => {
  // Every file here becomes a URL, and the non-null marks on usePathname()/useSearchParams() in
  // src are only safe while no Pages page (or _app, _document, _error) exists
  it('holds API route files only', () => {
    const files = listFiles(PAGES_DIR);

    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => !isApiRouteFile(file))).toEqual([]);
  });
});

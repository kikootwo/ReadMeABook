/**
 * Component: NZB upload names and source errors
 * Documentation: documentation/phase3/download-clients.md
 */

import { describe, expect, it } from 'vitest';
import { newznabNzbName, nzbSourceUnreachableMessage, sanitizeNzbName } from '@/lib/integrations/nzb-filename';

describe('newznabNzbName', () => {
  it('names a t=get upload after the release title, without unsafe characters', () => {
    expect(newznabNzbName('http://hydra.test:5076/api?t=get&id=abc', 'Author - Book: Part 1 / "Final"?', 'newznab')).toBe('Author - Book Part 1 Final.nzb');
    expect(newznabNzbName('https://nzb.test/hydra/API?t=get&id=1', 'A\u0001B<>|*\\C', 'newznab')).toBe('ABC.nzb');
  });

  it('caps the name at 150 characters', () => {
    const name = newznabNzbName('http://hydra.test:5076/api?t=get&id=abc', 'x'.repeat(400), 'newznab')!;
    expect(name).toBe(`${'x'.repeat(150)}.nzb`);
  });

  it('leaves other links, and a missing or empty title, to the usual naming', () => {
    expect(newznabNzbName('http://hydra.test:5076/api?t=search&id=abc', 'Book', 'newznab')).toBeNull();
    expect(newznabNzbName('http://prowlarr.test:9696/1/download?link=x', 'Book', 'newznab')).toBeNull();
    expect(newznabNzbName('http://hydra.test:5076/api?t=get&id=abc', undefined, 'newznab')).toBeNull();
    expect(newznabNzbName('http://hydra.test:5076/api?t=get&id=abc', '???', 'newznab')).toBeNull();
    expect(newznabNzbName('not a url', 'Book', 'newznab')).toBeNull();
    expect(sanitizeNzbName('  a   b  ')).toBe('a b');
  });

  it('leaves a t=get link to the usual naming on a Prowlarr install', () => {
    expect(newznabNzbName('http://hydra.test:5076/api?t=get&id=abc', 'Book', 'prowlarr')).toBeNull();
    expect(newznabNzbName('http://hydra.test:5076/api?t=get&id=abc', 'Book', undefined)).toBeNull();
  });
});

describe('nzbSourceUnreachableMessage', () => {
  it('keeps the Prowlarr wording and names the Newznab server on a Newznab install', () => {
    expect(nzbSourceUnreachableMessage('ECONNREFUSED')).toBe('Failed to download NZB file: Connection refused. Is Prowlarr running?');
    expect(nzbSourceUnreachableMessage('ETIMEDOUT', 'prowlarr')).toBe('Failed to download NZB file: Connection timed out. Check Prowlarr URL and network.');
    expect(nzbSourceUnreachableMessage('ECONNREFUSED', 'newznab')).toBe('Failed to download NZB file: Connection refused. Is the Newznab server running?');
    expect(nzbSourceUnreachableMessage('ENOTFOUND', 'newznab')).toBe('Failed to download NZB file: Connection timed out. Check the Newznab server URL and network.');
    expect(nzbSourceUnreachableMessage('EPIPE', 'newznab')).toBeNull();
    expect(nzbSourceUnreachableMessage(undefined)).toBeNull();
  });
});

/**
 * Component: Author Credentials Tests
 * Documentation: documentation/phase3/ranking-algorithm.md
 */

import { describe, expect, it } from 'vitest';
import { stripAuthorCredentials } from '@/lib/utils/author-credentials';

describe('stripAuthorCredentials', () => {
  it('drops a degree written after the name', () => {
    expect(stripAuthorCredentials('Matthew Walker PhD')).toBe('Matthew Walker');
    expect(stripAuthorCredentials('Matthew Walker Ph.D.')).toBe('Matthew Walker');
    expect(stripAuthorCredentials('Atul Gawande, MD')).toBe('Atul Gawande');
    expect(stripAuthorCredentials('Stephen R. Covey Jr.')).toBe('Stephen R. Covey');
  });

  it('keeps a name that is not a credential', () => {
    expect(stripAuthorCredentials('Dennis E. Taylor')).toBe('Dennis E. Taylor');
    expect(stripAuthorCredentials('R.A. Salvatore')).toBe('R.A. Salvatore');
    expect(stripAuthorCredentials('Andy Weir and John Smith')).toBe('Andy Weir and John Smith');
  });
});

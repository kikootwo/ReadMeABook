/**
 * Component: External Progress Note Tests
 * Documentation: documentation/backend/services/api-tokens.md
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExternalProgressNote, shownExternalProgress } from '@/components/requests/ExternalProgressNote';

const stored = { source: 'SoulSync', state: 'downloading', message: null, updatedAt: '2026-12-12T03:00:00Z' };

describe('shownExternalProgress', () => {
  it('shows a reported state while the request is open', () => {
    expect(shownExternalProgress('awaiting_search', stored)).toEqual(stored);
  });

  it('hides it once RMAB says the request is finished', () => {
    for (const status of ['available', 'cancelled', 'denied']) {
      expect(shownExternalProgress(status, stored)).toBeNull();
    }
  });

  it('ignores nothing reported or a value of another shape', () => {
    expect(shownExternalProgress('pending', null)).toBeNull();
    expect(shownExternalProgress('pending', { ...stored, state: 'available' })).toBeNull();
    expect(shownExternalProgress('pending', 'downloading')).toBeNull();
  });
});

describe('ExternalProgressNote', () => {
  it('names the app and what it is doing', () => {
    render(<ExternalProgressNote progress={{ ...stored, state: 'imported', message: 'Plex scan next' } as never} />);
    expect(screen.getByTestId('external-progress').textContent).toBe(
      'SoulSync: Imported, waiting for the library scan (Plex scan next)');
  });
});

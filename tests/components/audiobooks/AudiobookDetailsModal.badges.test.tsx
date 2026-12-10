/**
 * Component: Audiobook Details Modal, the status and Issue Reported badge row (#662)
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1', username: 'dave', role: 'user' } }) }));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ squareCovers: false }) }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => false, useSetExplicit: () => ({ setExplicit: vi.fn(), isLoading: false }) }));
vi.mock('@/lib/hooks/useAudiobooks', () => ({
  useAudiobookDetails: () => ({ audiobook: { asin: 'ASIN1', title: 'Book', author: 'Author', description: '' }, isLoading: false, error: null }),
}));
vi.mock('@/lib/hooks/useRequests', () => ({
  useCreateRequest: () => ({ createRequest: vi.fn(), isLoading: false }),
  useEbookStatus: () => ({ ebookStatus: null, revalidate: vi.fn() }),
  useDownloadStatus: () => ({ downloadAvailable: false, requestId: null }),
  useFetchEbookByAsin: () => ({ fetchEbook: vi.fn(), isLoading: false }),
}));
vi.mock('@/lib/hooks/useIgnoredAudiobooks', () => ({
  useIsIgnored: () => ({ isIgnored: false, ignoredId: null, isLoading: true }),
  useToggleIgnore: () => ({ addIgnore: vi.fn(), removeIgnore: vi.fn() }),
}));
vi.mock('@/components/requests/InteractiveTorrentSearchModal', () => ({ InteractiveTorrentSearchModal: () => null }));
vi.mock('next/image', () => ({ __esModule: true, default: () => null }));

const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

const ROW = 'mt-4 flex flex-wrap items-center justify-center sm:justify-start gap-2';

async function open(props: Partial<React.ComponentProps<typeof AudiobookDetailsModal>> = {}) {
  render(<AudiobookDetailsModal asin="ASIN1" isOpen={true} onClose={vi.fn()} isAvailable={true} requestStatus="available" {...props} />);
  await act(async () => {});
}

/** The badge pill (a span; the main action button also reads "In Your Library"). */
const badge = (text: string) => screen.getByText(text, { selector: 'span' });

beforeEach(() => vi.clearAllMocks());

describe('AudiobookDetailsModal badge row', () => {
  it.each([
    ['available', 'In Your Library'],
    ['downloaded', 'Downloaded'],
  ])('%s with an open issue: both badges share one wrapping row with a gap', async (requestStatus, label) => {
    await open({ requestStatus, hasReportedIssue: true });

    const row = screen.getByTestId('details-badges');
    expect(row.className).toBe(ROW);
    expect(Array.from(row.children)).toEqual([badge(label), badge('Issue Reported')]);
  });

  it('in the library, no issue: the status badge alone keeps its own block, no row', async () => {
    await open();

    expect(screen.queryByTestId('details-badges')).toBeNull();
    expect(badge('In Your Library').parentElement?.className).toBe('mt-4 inline-flex');
    expect(screen.queryByText('Issue Reported')).toBeNull();
  });

  it('a pending request (not in the library): the status badge alone keeps its own block, no row', async () => {
    await open({ isAvailable: false, requestStatus: 'pending', hasReportedIssue: true });

    expect(screen.queryByTestId('details-badges')).toBeNull();
    expect(badge('Requested').parentElement?.className).toBe('mt-4 inline-flex');
    expect(screen.queryByText('Issue Reported')).toBeNull();
  });

  it('no access yet (libraryAccess set): neither badge, no row', async () => {
    await open({ libraryAccess: 'request', hasReportedIssue: true });

    expect(screen.queryByTestId('details-badges')).toBeNull();
    expect(screen.queryByText('Issue Reported')).toBeNull();
    expect(screen.queryByText('In Your Library', { selector: 'span' })).toBeNull();
  });
});

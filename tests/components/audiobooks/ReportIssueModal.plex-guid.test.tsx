/**
 * Component: Report Issue Modal Tests, the linked library item (#639)
 * Documentation: documentation/frontend/components.md
 *
 * A card owned through another edition links that library item by `plexGuid`. The card hands it to
 * the details modal, and the report form sends it with the report; a card without one sends none.
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportIssueMock = vi.hoisted(() => vi.fn());
const detailsProps = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock('@/lib/hooks/useReportedIssues', () => ({
  useReportIssue: () => ({ reportIssue: reportIssueMock, isLoading: false, error: null }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }));
vi.mock('@/lib/hooks/useRequests', () => ({ useCreateRequest: () => ({ createRequest: vi.fn(), isLoading: false }) }));
vi.mock('@/components/audiobooks/AudiobookDetailsModal', () => ({
  AudiobookDetailsModal: (props: Record<string, unknown>) => { detailsProps.push(props); return null; },
}));
// eslint-disable-next-line @next/next/no-img-element -- a plain <img> stands in for next/image
vi.mock('next/image', () => ({ __esModule: true, default: ({ src }: { src: string }) => <img src={src} alt="" /> }));

const { ReportIssueModal } = await import('@/components/audiobooks/ReportIssueModal');
const { AudiobookCard } = await import('@/components/audiobooks/AudiobookCard');

const ASIN = 'B0CARDED01';

async function submit(plexGuid?: string | null) {
  render(
    <ReportIssueModal isOpen onClose={vi.fn()} onSuccess={vi.fn()} asin={ASIN} bookTitle="Card Title" bookAuthor="Card Author" plexGuid={plexGuid} />
  );
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Audio skips' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Submit Report' })); });
}

beforeEach(() => {
  reportIssueMock.mockReset();
  reportIssueMock.mockResolvedValue({ id: 'issue-1' });
  detailsProps.length = 0;
});

describe('ReportIssueModal: plexGuid', () => {
  it('sends the card plexGuid with the report', async () => {
    await submit('library-item-1');

    expect(reportIssueMock).toHaveBeenCalledWith(ASIN, 'Audio skips', expect.objectContaining({ title: 'Card Title', plexGuid: 'library-item-1' }));
  });

  it('sends no plexGuid when the card has none', async () => {
    await submit(null);

    expect(reportIssueMock).toHaveBeenCalledTimes(1);
    expect(reportIssueMock.mock.calls[0][2].plexGuid).toBeUndefined();
  });
});

describe('AudiobookCard: plexGuid', () => {
  it('hands the card plexGuid to the details modal', () => {
    render(<AudiobookCard audiobook={{ asin: ASIN, title: 'Card Title', author: 'Card Author', isAvailable: true, plexGuid: 'library-item-1' }} />);

    expect(detailsProps.at(-1)).toMatchObject({ asin: ASIN, plexGuid: 'library-item-1' });
  });
});

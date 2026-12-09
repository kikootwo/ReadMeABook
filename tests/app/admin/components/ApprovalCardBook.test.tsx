/**
 * Component: Approval Card Book Block Tests
 * Documentation: documentation/admin-features/request-approval.md
 */

// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ squareCovers: true, explicitOn: false }));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ squareCovers: state.squareCovers }) }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => state.explicitOn }));

import { ApprovalCardBook, type ApprovalCardBookRequest } from '@/app/admin/components/ApprovalCardBook';

const base: ApprovalCardBookRequest = {
  type: 'audiobook',
  createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  audiobook: { title: 'Harbor of Glass', author: 'Tomas Reyes', narrator: 'Lena Park', year: 2021, coverArtUrl: 'https://example.test/c.jpg', audibleAsin: 'B0TEST0001' },
  user: { plexUsername: 'reader-with-a-long-username-xx', avatarUrl: null },
};
const show = (patch: Partial<ApprovalCardBookRequest> = {}, book: Partial<ApprovalCardBookRequest['audiobook']> = {}) => {
  const onShowDetails = vi.fn();
  render(<ApprovalCardBook request={{ ...base, ...patch, audiobook: { ...base.audiobook, ...book } }} onShowDetails={onShowDetails} />);
  return onShowDetails;
};

afterEach(() => {
  state.squareCovers = true;
  state.explicitOn = false;
});

describe('ApprovalCardBook', () => {
  it('shows the cover, falling back to the placeholder', () => {
    show({}, { coverArtUrl: null });
    expect(screen.getByRole('img', { name: 'Harbor of Glass' })).toHaveAttribute('src', '/placeholder_cover.svg');
  });

  it('shows the authors with the year, and the narrators', () => {
    show({}, { author: 'Mara Quill, Ben Ortiz, Ruggero Leò - translator' });
    const authors = screen.getByTestId('approval-authors');
    expect(authors).toHaveTextContent('Mara Quill, Ben Ortiz and 1 more · 2021');
    // The count is its own text, apart from the names (the names may be cut, the count is not)
    expect(within(authors).getByText('and 1 more')).toBeInTheDocument();
    expect(screen.getByTestId('approval-narrators')).toHaveTextContent('Narrated by Lena Park');
  });

  it("leaves the narrator out of an ebook request (the record is the audiobook's)", () => {
    show({ type: 'ebook' });
    expect(screen.queryByTestId('approval-narrators')).toBeNull();
    expect(screen.queryByText(/Narrated by/)).toBeNull();
  });

  it('shows the stored credits in full, with no hover text, for a book without an ASIN', () => {
    const author = 'Mara Quill, Ben Ortiz, Ruggero Leò - translator';
    const narrator = 'Ola Brandt, Ben Ortiz, Lena Park';
    show({}, { audibleAsin: null, author, narrator });
    expect(screen.getByTestId('approval-authors')).toHaveTextContent(`${author} · 2021`);
    expect(screen.getByTestId('approval-narrators')).toHaveTextContent(`Narrated by ${narrator}`);
    expect(screen.queryByText(/and \d+ more/)).toBeNull();
    expect(screen.getByTestId('approval-authors')).not.toHaveAttribute('title');
    expect(screen.getByTestId('approval-narrators')).not.toHaveAttribute('title');
  });

  it('shows a two-part "Last, First" author as stored', () => {
    show({}, { author: 'Le Guin, Ursula K.' });
    expect(screen.getByTestId('approval-authors')).toHaveTextContent(/^Le Guin, Ursula K\. · 2021$/);
  });

  it('shows a "Last, First" author as stored and leaves out a missing year and narrator', () => {
    show({}, { author: 'Smith, John', year: null, narrator: null });
    expect(screen.getByTestId('approval-authors')).toHaveTextContent(/^Smith, John$/);
    expect(screen.queryByTestId('approval-narrators')).toBeNull();
  });

  it('shows the Ebook pill on ebook requests and never the Explicit one there', () => {
    state.explicitOn = true;
    show({ type: 'ebook', explicit: true });
    expect(screen.getByText('Ebook')).toBeInTheDocument();
    expect(screen.queryByText('Explicit')).toBeNull();
  });

  it('shows the Explicit pill on a marked audiobook request only while the setting is on', () => {
    state.explicitOn = true;
    const { unmount } = render(<ApprovalCardBook request={{ ...base, explicit: true }} onShowDetails={vi.fn()} />);
    expect(screen.getByText('Explicit')).toBeInTheDocument();
    unmount();
    state.explicitOn = false;
    show({ explicit: true });
    expect(screen.queryByText('Explicit')).toBeNull();
  });

  it('opens the details from a button, shown only for a book with an ASIN', () => {
    const onShowDetails = show();
    fireEvent.click(screen.getByRole('button', { name: 'View book details' }));
    expect(onShowDetails).toHaveBeenCalledTimes(1);
  });

  it('has no details button without an ASIN', () => {
    show({}, { audibleAsin: null });
    expect(screen.queryByRole('button', { name: 'View book details' })).toBeNull();
  });

  it("shows the requester's whole name, then the time on its own line, with no dot between them", () => {
    show();
    const requester = screen.getByTestId('approval-requester');
    expect(requester).toHaveTextContent(/^reader-with-a-long-username-xx\s*about 2 hours ago$/);
    expect(requester.textContent).not.toContain('·');
    expect(screen.getByTestId('approval-requester-name').textContent).toBe('reader-with-a-long-username-xx');
    expect(screen.getByTestId('approval-requested-at').textContent).toBe('about 2 hours ago');
  });
});

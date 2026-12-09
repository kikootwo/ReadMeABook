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
  it.each([
    [true, 'aspect-square', 'w-[5.5rem]'],
    [false, 'aspect-[2/3]', 'w-16'],
  ])('cover follows the square-covers preference (%s)', (square, aspect, width) => {
    state.squareCovers = square;
    show();
    const cover = screen.getByRole('img', { name: 'Harbor of Glass' });
    expect(cover.className).toContain(aspect);
    expect(cover.className).toContain(width);
    expect(cover.className).not.toContain('h-16');
  });

  it('shows the authors with the year, and the narrators', () => {
    show({}, { author: 'Mara Quill, Ben Ortiz, Ruggero Leò - translator' });
    expect(screen.getByTestId('approval-authors')).toHaveTextContent('Mara Quill, Ben Ortiz and 1 more · 2021');
    expect(screen.getByTestId('approval-narrators')).toHaveTextContent('Narrated by Lena Park');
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

  it('opens the details from a 28 px button, shown only for a book with an ASIN', () => {
    const onShowDetails = show();
    const button = screen.getByRole('button', { name: 'View book details' });
    expect(button.className).toMatch(/(^| )p-1( |$)/);
    fireEvent.click(button);
    expect(onShowDetails).toHaveBeenCalledTimes(1);
  });

  it('has no details button without an ASIN', () => {
    show({}, { audibleAsin: null });
    expect(screen.queryByRole('button', { name: 'View book details' })).toBeNull();
  });

  it('puts the requester and the time on one line, keeping the readable dark grey', () => {
    show();
    const line = screen.getByTestId('approval-requester');
    expect(line).toHaveTextContent(/^reader-with-a-long-username-xx·about 2 hours ago$/);
    expect(within(line).getByText('reader-with-a-long-username-xx').className).toContain('truncate');
    expect(line.className).toContain('dark:text-gray-400');
    expect(line.className).not.toContain('dark:text-gray-500');
  });
});

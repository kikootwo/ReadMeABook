/**
 * Component: Request Card Layout Tests (covers, header, details line, credits disclosure)
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const preferences = vi.hoisted(() => ({ squareCovers: false }));

vi.mock('@/lib/hooks/useRequests', () => ({
  useCancelRequest: () => ({ cancelRequest: vi.fn(), isLoading: false }),
}));
vi.mock('@/components/audiobooks/AudiobookDetailsModal', () => ({ AudiobookDetailsModal: () => null }));
vi.mock('next/image', () => ({
  __esModule: true,
  // eslint-disable-next-line @next/next/no-img-element
  default: ({ fill, alt, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { fill?: boolean }) => <img alt={alt ?? ''} data-fill={fill ? 'true' : undefined} {...props} />,
}));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => preferences }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1', role: 'user' } }) }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => false, useSetExplicit: () => ({ setExplicit: vi.fn() }) }));

import { RequestCard } from '@/components/requests/RequestCard';

type CardRequest = React.ComponentProps<typeof RequestCard>['request'];

const baseRequest: CardRequest = {
  id: 'req-1',
  status: 'pending',
  progress: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  audiobook: { id: 'book-1', title: 'Test Book', author: 'Test Author' },
};
const fullBook = {
  ...baseRequest.audiobook,
  narrator: 'Lena Park',
  year: 2014,
  series: 'Glass Harbor',
  seriesPart: '1',
  description: '  A made-up summary.\n\nSecond paragraph.  ',
};
const card = (request: Partial<CardRequest>) => render(<RequestCard request={{ ...baseRequest, ...request }} />);

afterEach(() => {
  preferences.squareCovers = false;
  vi.restoreAllMocks();
});

describe('RequestCard covers', () => {
  it.each([
    [false, ['w-16', 'sm:w-24', 'aspect-[2/3]'], '96px'],
    [true, ['w-24', 'sm:w-36', 'aspect-square'], '144px'],
  ])('square covers %s: the larger cover box', (square, classes, sizes) => {
    preferences.squareCovers = square;
    card({ audiobook: { ...baseRequest.audiobook, coverArtUrl: 'https://example.test/c.jpg' } });
    const img = screen.getByRole('img', { name: 'Test Book' });
    for (const c of classes) expect(img.parentElement!.classList.contains(c)).toBe(true);
    expect(img).toHaveAttribute('sizes', sizes);
  });
});

describe('RequestCard header', () => {
  it('shows narrators, year and series on one details line', () => {
    card({ audiobook: fullBook });
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/^Narrated by Lena Park · 2014 · Glass Harbor, Book 1$/);
  });

  it('prints a stored "Book 1" part once', () => {
    card({ audiobook: { ...fullBook, seriesPart: 'Book 1' } });
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/Glass Harbor, Book 1$/);
    expect(screen.queryByText(/Book Book/)).toBeNull();
  });

  it('leaves out the parts a book lacks, and the line when it has none', () => {
    const { unmount } = card({ audiobook: { ...baseRequest.audiobook, year: 2014, series: 'Saga' } });
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/^2014 · Saga$/);
    unmount();
    card({});
    expect(screen.queryByTestId('request-book-details')).toBeNull();
    expect(screen.queryByTestId('request-book-description')).toBeNull();
  });

  it('shows the description as one paragraph, hidden on phones', () => {
    card({ audiobook: fullBook });
    const description = screen.getByTestId('request-book-description');
    expect(description.textContent).toBe('A made-up summary. Second paragraph.');
    expect(description.className).toMatch(/(^| )hidden( |$)/);
    expect(description.className).toContain('sm:line-clamp-2');
  });

  it('keeps the status and Ebook labels as visible text at every width (no icon-only pill)', () => {
    card({ status: 'available', type: 'ebook', audiobook: fullBook });
    const badges = screen.getByTestId('request-card-badges');
    expect(within(badges).getByText('Available').className).not.toContain('sr-only');
    expect(within(badges).getByText('Ebook')).toBeInTheDocument();
    expect(badges.querySelector('.sr-only')).toBeNull();
    // The pills follow the title (own row on phones, top right from sm)
    expect(screen.getByRole('heading', { name: 'Test Book' }).nextElementSibling).toBe(badges);
  });

  it('shows "Setting up..." outside the pills while there is no bar, and no "Active" note beside a bar', () => {
    const { unmount } = card({ status: 'downloading', progress: 0, audiobook: fullBook });
    expect(screen.getByTestId('request-card-badges')).not.toHaveTextContent('Setting up...');
    expect(screen.getByText('Setting up...')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    unmount();
    card({ status: 'downloading', progress: 45, audiobook: fullBook });
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '45');
    expect(screen.queryByText('Active')).toBeNull();
  });

  it('puts the bar, the error toggle and the date row outside the cover row', () => {
    card({ status: 'failed', errorMessage: 'Boom', audiobook: fullBook });
    const footer = screen.getByTestId('request-card-footer');
    expect(footer).toHaveTextContent(/Requested just now/);
    expect(footer.contains(screen.getByRole('heading', { name: 'Test Book' }))).toBe(false);
    expect(footer.contains(screen.getByRole('button', { name: 'Show error' }))).toBe(false);
  });

  it.each([
    [0, 'Requested just now'],
    [86400000 + 60000, 'Requested yesterday'],
  ])('reads the request time as one lowercase phrase (%i ms ago)', (ago, text) => {
    card({ createdAt: new Date(Date.now() - ago).toISOString() });
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

describe('RequestCard credits disclosure', () => {
  const CREDITS = 'Mara Quill, Henry Vale, Jr., Ruggero Leò - translator, Iris Fenwick';

  it('has no chevron when nothing is left out', () => {
    card({ audiobook: { ...fullBook, author: 'Smith, John' } });
    expect(screen.getByTestId('request-book-authors')).toHaveTextContent(/^By Smith, John$/);
    expect(screen.queryByRole('button', { name: /full credits/ })).toBeNull();
  });

  it('counts the role credit, then shows the stored strings as they are behind the chevron', () => {
    const narrator = 'Ola Brandt, Ben Ortiz, Lena Park';
    card({ audiobook: { ...fullBook, author: CREDITS, narrator } });
    const authors = screen.getByTestId('request-book-authors');
    expect(authors).toHaveTextContent(/^By Mara Quill, Henry Vale, Jr\. and 2 more$/);
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/^Narrated by Ola Brandt, Ben Ortiz and 1 more · /);

    const chevron = screen.getByRole('button', { name: 'Show full credits' });
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
    expect(chevron.getAttribute('aria-controls')!.split(' ')).toEqual([authors.id, screen.getByTestId('request-book-details').id]);
    fireEvent.click(chevron);

    expect(screen.getByRole('button', { name: 'Hide full credits' })).toHaveAttribute('aria-expanded', 'true');
    expect(authors).toHaveTextContent(`By ${CREDITS}`);
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(`Narrated by ${narrator} · 2014 · Glass Harbor, Book 1`);
    fireEvent.click(screen.getByRole('button', { name: 'Hide full credits' }));
    expect(authors).toHaveTextContent(/and 2 more$/);
  });

  it('shows the chevron when a line is cut off, though nothing is summarized', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    // No details line: only the authors line can be the one cut off
    card({ audiobook: { ...baseRequest.audiobook, author: 'Smith, John' } });
    expect(screen.queryByTestId('request-book-details')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show full credits' })).toBeInTheDocument();
  });

  it('keeps the credits text itself a plain paragraph, not a control', () => {
    card({ audiobook: { ...fullBook, author: CREDITS } });
    const authors = screen.getByTestId('request-book-authors');
    expect(authors.tagName).toBe('P');
    expect(authors).not.toHaveAttribute('role');
    expect(authors).not.toHaveAttribute('tabindex');
    expect(authors).not.toHaveAttribute('title');
  });
});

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
    [false, '96px'],
    [true, '144px'],
  ])('square covers %s: asks for an image as large as the cover box', (square, sizes) => {
    preferences.squareCovers = square;
    card({ audiobook: { ...baseRequest.audiobook, coverArtUrl: 'https://example.test/c.jpg' } });
    expect(screen.getByRole('img', { name: 'Test Book' })).toHaveAttribute('sizes', sizes);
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

  it('shows the description as one paragraph', () => {
    card({ audiobook: fullBook });
    expect(screen.getByTestId('request-book-description').textContent).toBe('A made-up summary. Second paragraph.');
  });

  it('labels the status and Ebook pills with text', () => {
    card({ status: 'available', type: 'ebook', audiobook: fullBook });
    const badges = screen.getByTestId('request-card-badges');
    expect(within(badges).getByText('Available')).toBeInTheDocument();
    expect(within(badges).getByText('Ebook')).toBeInTheDocument();
  });

  it('leaves the narrator out of an ebook request (the record is the audiobook\'s)', () => {
    const { unmount } = card({ type: 'ebook', audiobook: fullBook });
    expect(screen.queryByText(/Narrated by/)).toBeNull();
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/^2014 · Glass Harbor, Book 1$/);
    unmount();
    card({ type: 'audiobook', audiobook: fullBook });
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/^Narrated by Lena Park · /);
  });

  it('leaves out an ebook request\'s narrator line entirely when the book has no year or series', () => {
    card({ type: 'ebook', audiobook: { ...baseRequest.audiobook, narrator: 'Lena Park' } });
    expect(screen.queryByTestId('request-book-details')).toBeNull();
  });

  it('shows only the library copy\'s fields on a card that follows another edition', () => {
    card({ status: 'available', audiobook: { ...fullBook, libraryAsin: 'B0LIBRARY1', title: 'Library Title', author: 'Lib Author', narrator: 'Lib Narrator' } });
    expect(screen.getByRole('heading', { name: 'Library Title' })).toBeInTheDocument();
    expect(screen.getByTestId('request-book-authors')).toHaveTextContent(/^By Lib Author$/);
    // The requested edition's year, series and summary are left out
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(/^Narrated by Lib Narrator$/);
    expect(screen.queryByText(/2014|Glass Harbor/)).toBeNull();
    expect(screen.queryByTestId('request-book-description')).toBeNull();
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

/** A line as one width reads it: the phone summary ('short') or the one from sm ('full'), the other left out */
const at = (el: HTMLElement, variant: 'short' | 'full') => {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(`[data-testid="credits-${variant === 'short' ? 'full' : 'short'}"]`).forEach((n) => n.remove());
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
};

describe('RequestCard credits disclosure', () => {
  const CREDITS = 'Mara Quill, Henry Vale, Jr., Ruggero Leò - translator, Iris Fenwick';

  it.each(['Smith, John', 'Le Guin, Ursula K.', 'Ada Marlow, Ben Ortiz'])('shows "%s" as stored, with no chevron', (author) => {
    card({ audiobook: { ...fullBook, author } });
    expect(screen.getByTestId('request-book-authors')).toHaveTextContent(new RegExp(`^By ${author.replace(/\./g, '\\.')}$`));
    expect(screen.queryByRole('button', { name: /full credits/ })).toBeNull();
  });

  it('counts the role credit, then shows the stored strings as they are behind the chevron', () => {
    const narrator = 'Ola Brandt, Ben Ortiz, Lena Park';
    card({ audiobook: { ...fullBook, author: CREDITS, narrator } });
    const authors = screen.getByTestId('request-book-authors');
    const details = screen.getByTestId('request-book-details');
    // From sm two names and the count; below sm one name and the count of the rest
    expect(at(authors, 'full')).toBe('By Mara Quill, Henry Vale, Jr. and 2 more');
    expect(at(authors, 'short')).toBe('By Mara Quill and 3 more');
    // The count is its own text, apart from the names (the names may be cut, the count is not)
    expect(within(within(authors).getByTestId('credits-full')).getByText('and 2 more')).toBeInTheDocument();
    expect(within(within(authors).getByTestId('credits-short')).getByText('and 3 more')).toBeInTheDocument();
    expect(at(details, 'full')).toBe('Narrated by Ola Brandt, Ben Ortiz and 1 more · 2014 · Glass Harbor, Book 1');
    expect(at(details, 'short')).toBe('Narrated by Ola Brandt and 2 more · 2014 · Glass Harbor, Book 1');

    const chevron = screen.getByRole('button', { name: 'Show full credits' });
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
    expect(chevron.getAttribute('aria-controls')!.split(' ')).toEqual([authors.id, screen.getByTestId('request-book-details').id]);
    fireEvent.click(chevron);

    expect(screen.getByRole('button', { name: 'Hide full credits' })).toHaveAttribute('aria-expanded', 'true');
    expect(authors).toHaveTextContent(`By ${CREDITS}`);
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(`Narrated by ${narrator} · 2014 · Glass Harbor, Book 1`);
    expect(within(authors).queryByTestId('credits-short')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hide full credits' }));
    expect(at(authors, 'full')).toBe('By Mara Quill, Henry Vale, Jr. and 2 more');
    expect(at(authors, 'short')).toBe('By Mara Quill and 3 more');
  });

  it('opens the narrators alone: the chevron shows for a summarized cast under a single author', () => {
    const cast = 'Ola Brandt, Ben Ortiz, Lena Park, Sam Okafor';
    card({ audiobook: { ...fullBook, author: 'Kira Holt', narrator: cast } });
    expect(at(screen.getByTestId('request-book-details'), 'full')).toMatch(/^Narrated by Ola Brandt, Ben Ortiz and 2 more · /);
    expect(at(screen.getByTestId('request-book-details'), 'short')).toMatch(/^Narrated by Ola Brandt and 3 more · /);
    fireEvent.click(screen.getByRole('button', { name: 'Show full credits' }));
    expect(screen.getByTestId('request-book-details')).toHaveTextContent(`Narrated by ${cast} · 2014`);
  });

  it('brings up no chevron for a long line that is not summarized (the line wraps)', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    card({ audiobook: { ...fullBook, author: 'Wilhelmina Featherstonehaugh-Cholmondeley' } });
    expect(screen.getByTestId('request-book-authors')).toHaveTextContent(/^By Wilhelmina Featherstonehaugh-Cholmondeley$/);
    expect(screen.queryByRole('button', { name: /full credits/ })).toBeNull();
  });

  it('keeps the credits text itself plain text, not a control or a hover tooltip', () => {
    card({ audiobook: { ...fullBook, author: CREDITS } });
    const authors = screen.getByTestId('request-book-authors');
    expect(screen.getAllByRole('button').some((b) => b.contains(authors) || authors.contains(b))).toBe(false);
    expect(authors).not.toHaveAttribute('tabindex');
    expect(authors).not.toHaveAttribute('title');
  });
});

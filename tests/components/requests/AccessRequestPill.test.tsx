/**
 * Component: Access request pill on My Requests cards and the dashboard approval cards
 * Documentation: documentation/frontend/components.md
 *
 * The pill reads "Access request" at every width (plain text, no tooltip, never shrinks); a request
 * without the field renders exactly as before.
 */

// @vitest-environment jsdom

import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/useRequests', () => ({ useCancelRequest: () => ({ cancelRequest: vi.fn(), isLoading: false }) }));
vi.mock('@/components/audiobooks/AudiobookDetailsModal', () => ({ AudiobookDetailsModal: () => null }));
vi.mock('next/image', () => ({
  __esModule: true,
  // eslint-disable-next-line @next/next/no-img-element
  default: ({ fill, alt, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { fill?: boolean }) => <img alt={alt ?? ''} data-fill={fill ? 'true' : undefined} {...props} />,
}));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ squareCovers: false }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1', role: 'user' } }) }));
vi.mock('@/lib/hooks/useExplicitMark', () => ({ useExplicitMarkEnabled: () => false, useSetExplicit: () => ({ setExplicit: vi.fn() }) }));

import { AccessRequestPill } from '@/components/requests/EbookPill';
import { RequestCard } from '@/components/requests/RequestCard';
import { ApprovalCardBook, type ApprovalCardBookRequest } from '@/app/admin/components/ApprovalCardBook';

type CardRequest = React.ComponentProps<typeof RequestCard>['request'];
const cardRequest: CardRequest = {
  id: 'req-1',
  status: 'awaiting_approval',
  progress: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  audiobook: { id: 'book-1', title: 'Harbor of Glass', author: 'Tomas Reyes', audibleAsin: 'B0TEST0001' },
};
const approval: ApprovalCardBookRequest = {
  type: 'audiobook',
  createdAt: new Date().toISOString(),
  audiobook: { title: 'Harbor of Glass', author: 'Tomas Reyes', narrator: null, year: null, coverArtUrl: null, audibleAsin: 'B0TEST0001' },
  user: { plexUsername: 'carol', avatarUrl: null },
};

describe('AccessRequestPill', () => {
  it('reads "Access request": plain span, no tooltip, never wraps or shrinks', () => {
    render(<AccessRequestPill />);
    const pill = screen.getByText('Access request');

    expect(pill.tagName).toBe('SPAN');
    expect(pill.getAttribute('title')).toBeNull();
    expect(pill.className).toContain('whitespace-nowrap');
    expect(pill.className).toContain('flex-shrink-0');
    expect(pill.className).not.toMatch(/\b(hidden|sm:inline|sr-only)\b/);
  });
});

describe('RequestCard (My Requests)', () => {
  it('an access request shows the pill in the badges row, after the status', () => {
    render(<RequestCard request={{ ...cardRequest, accessRequest: true }} showActions={false} />);
    const badges = screen.getByTestId('request-card-badges');

    expect(within(badges).getByText('Access request')).toBeTruthy();
    expect(badges.lastElementChild?.textContent).toBe('Access request');
  });

  it.each([[undefined], [false]])('accessRequest %s: no pill, the same markup as without the field', (accessRequest) => {
    const { container: without } = render(<RequestCard request={cardRequest} showActions={false} />);
    const { container: withField } = render(<RequestCard request={{ ...cardRequest, accessRequest }} showActions={false} />);

    // React useId values differ per render; everything else must match
    const stable = (html: string) => html.replace(/_r_\w+_/g, 'ID');
    expect(screen.queryByText('Access request')).toBeNull();
    expect(stable(withField.innerHTML)).toBe(stable(without.innerHTML));
  });

  it('never on an ebook request', () => {
    render(<RequestCard request={{ ...cardRequest, type: 'ebook', accessRequest: true }} showActions={false} />);

    expect(screen.queryByText('Access request')).toBeNull();
  });
});

describe('ApprovalCardBook (dashboard approval card)', () => {
  it('an access request: the pill takes its own row under the title at every width, a wide one included', () => {
    render(<ApprovalCardBook request={{ ...approval, accessRequest: true }} onShowDetails={vi.fn()} />);
    const pill = screen.getByText('Access request');
    const slot = pill.parentElement!;
    const row = slot.parentElement!;
    const classes = (el: Element) => el.className.split(/\s+/);

    expect(row.querySelector('h3')?.textContent).toBe('Harbor of Glass');
    expect(classes(row)).toContain('flex-wrap');
    expect(classes(slot)).toEqual(expect.arrayContaining(['order-last', 'basis-full']));
    // No breakpoint class puts the pill back beside the title on a wide screen (the card is narrowest in the 2 and 3 column grids)
    expect([...classes(row), ...classes(slot)].filter((c) => /^(sm|md|lg|xl|2xl):/.test(c))).toEqual([]);
    expect(row.querySelector('button[aria-label="View book details"]')).not.toBeNull();
  });

  it.each([[undefined], [false]])('accessRequest %s: no pill, the same markup as without the field', (accessRequest) => {
    const { container: without } = render(<ApprovalCardBook request={approval} onShowDetails={vi.fn()} />);
    const { container: withField } = render(<ApprovalCardBook request={{ ...approval, accessRequest }} onShowDetails={vi.fn()} />);

    expect(screen.queryByText('Access request')).toBeNull();
    expect(withField.innerHTML).toBe(without.innerHTML);
  });
});

/**
 * Component: Request Actions Dropdown Tests
 * Documentation: documentation/admin-features/request-deletion.md
 */

// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RequestActionsDropdown } from '@/app/admin/components/RequestActionsDropdown';

// Real refs (attached by the component), so the click-outside handler sees the button and the menu
vi.mock('@/hooks/useSmartDropdownPosition', () => ({
  useSmartDropdownPosition: () => ({
    containerRef: React.useRef<HTMLDivElement>(null),
    dropdownRef: React.useRef<HTMLDivElement>(null),
    positionAbove: false,
    style: { position: 'fixed', top: 0, left: 0, minWidth: 120 },
  }),
}));

vi.mock('@/components/requests/InteractiveTorrentSearchModal', () => ({
  InteractiveTorrentSearchModal: ({
    isOpen,
    audiobook,
  }: {
    isOpen: boolean;
    audiobook: { title: string; author: string };
  }) => (isOpen ? <div>Interactive search for {audiobook.title}</div> : null),
}));

vi.mock('@/app/admin/components/AdjustSearchTermsModal', () => ({
  AdjustSearchTermsModal: () => null,
}));

describe('RequestActionsDropdown', () => {
  it('exposes manual search, interactive search, cancel, and delete actions', async () => {
    const onManualSearch = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn();

    vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(
      <RequestActionsDropdown
        request={{
          requestId: 'req-1',
          title: 'Pending Book',
          author: 'Author',
          status: 'pending',
        }}
        onManualSearch={onManualSearch}
        onCancel={onCancel}
        onDelete={onDelete}
      />
    );

    fireEvent.click(screen.getByTitle('Actions'));

    expect(screen.getByText('Manual Search')).toBeInTheDocument();
    expect(screen.getByText('Interactive Search')).toBeInTheDocument();
    expect(screen.getByText('Cancel Request')).toBeInTheDocument();
    expect(screen.getByText('Delete Request')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Manual Search'));
    await waitFor(() => expect(onManualSearch).toHaveBeenCalledWith('req-1'));

    fireEvent.click(screen.getByTitle('Actions'));
    fireEvent.click(screen.getByText('Interactive Search'));
    expect(screen.getByText('Interactive search for Pending Book')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Actions'));
    fireEvent.click(screen.getByText('Cancel Request'));
    // No download yet: the short line, nothing about "this request's download"
    expect(screen.getByText('Cancel "Pending Book"? RMAB stops looking for this book.')).toBeInTheDocument();
    expect(screen.queryByText(/this request's download/)).toBeNull();
    expect(screen.queryByText(/Cancelling will stop the download/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith('req-1'));

    fireEvent.click(screen.getByTitle('Actions'));
    fireEvent.click(screen.getByText('Delete Request'));
    expect(onDelete).toHaveBeenCalledWith('req-1', 'Pending Book');
  });

  it('uses configured base URL for ebook View Source link', () => {
    render(
      <RequestActionsDropdown
        request={{
          requestId: 'req-ebook',
          title: 'Ebook Title',
          author: 'Author',
          status: 'downloaded',
          type: 'ebook',
          torrentUrl: JSON.stringify(['https://annas-archive.gl/slow_download/abc123def456abc123def456abc123de/0/5']),
        }}
        onManualSearch={vi.fn().mockResolvedValue(undefined)}
        onCancel={vi.fn().mockResolvedValue(undefined)}
        onDelete={vi.fn()}
        annasArchiveBaseUrl="https://custom-mirror.org"
      />
    );

    fireEvent.click(screen.getByTitle('Actions'));
    const viewSourceLink = screen.getByText('View Source').closest('a');
    expect(viewSourceLink).toHaveAttribute('href', 'https://custom-mirror.org/md5/abc123def456abc123def456abc123de');
  });

  it('shows view source and ebook fetch when available', async () => {
    const onFetchEbook = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn();

    render(
      <RequestActionsDropdown
        request={{
          requestId: 'req-2',
          title: 'Downloaded Book',
          author: 'Author',
          status: 'downloaded',
          torrentUrl: 'https://example.com/torrent',
        }}
        onManualSearch={vi.fn().mockResolvedValue(undefined)}
        onCancel={vi.fn().mockResolvedValue(undefined)}
        onDelete={onDelete}
        onFetchEbook={onFetchEbook}
        ebookSidecarEnabled
      />
    );

    fireEvent.click(screen.getByTitle('Actions'));

    expect(screen.getByText('View Source')).toBeInTheDocument();
    expect(screen.getByText('Grab Ebook')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Grab Ebook'));
    await waitFor(() => expect(onFetchEbook).toHaveBeenCalledWith('req-2'));
  });
});

describe('RequestActionsDropdown open and close (#666)', () => {
  const renderMenu = (onManualSearch = vi.fn().mockResolvedValue(undefined)) => {
    render(
      <div>
        <p>Outside the menu</p>
        <RequestActionsDropdown
          request={{ requestId: 'req-666', title: 'Menu Book', author: 'Author', status: 'pending' }}
          onManualSearch={onManualSearch}
          onCancel={vi.fn().mockResolvedValue(undefined)}
          onDelete={vi.fn()}
        />
      </div>
    );
    return { button: screen.getByTitle('Actions'), onManualSearch };
  };

  it('closes when the Actions button is clicked a second time', async () => {
    const user = userEvent.setup();
    const { button } = renderMenu();

    await user.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    await user.click(button);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape and returns focus to the Actions button', async () => {
    const user = userEvent.setup();
    const { button } = renderMenu();

    await user.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    screen.getByRole('menuitem', { name: /Manual Search/ }).focus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('still closes on a click outside the menu', async () => {
    const user = userEvent.setup();
    const { button } = renderMenu();

    await user.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    await user.click(screen.getByText('Outside the menu'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('still closes after an item is chosen', async () => {
    const user = userEvent.setup();
    const { button, onManualSearch } = renderMenu();

    await user.click(button);
    await user.click(screen.getByRole('menuitem', { name: /Manual Search/ }));
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(onManualSearch).toHaveBeenCalledWith('req-666'));
  });
});

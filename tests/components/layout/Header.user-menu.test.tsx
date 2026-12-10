/**
 * Component: Header user menu open and close tests (#671)
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../helpers/render';

// The real useSmartDropdownPosition runs here: its refs are attached by the component, so the click-outside
// handler sees the real avatar button wrapper and the real portaled menu.
describe('Header user menu open and close (#671)', () => {
  let Header: typeof import('@/components/layout/Header').Header;

  beforeAll(async () => {
    ({ Header } = await import('@/components/layout/Header'));
  });

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ json: vi.fn().mockResolvedValue({ version: 'v.test' }) })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('data-theme');
  });

  const renderHeader = () => {
    renderWithProviders(
      <div>
        <p>Outside the menu</p>
        <Header />
      </div>,
      {
        auth: {
          user: { id: 'user-671', plexId: 'plex-671', username: 'reader', role: 'user', authProvider: 'local' },
          isLoading: false,
        },
      }
    );
    return screen.getByText('reader').closest('button') as HTMLButtonElement;
  };

  const openMenu = async (user: ReturnType<typeof userEvent.setup>, button: HTMLButtonElement) => {
    await user.click(button);
    expect(await screen.findByText('Logout')).toBeInTheDocument();
  };

  it('closes on a click outside the menu', async () => {
    const user = userEvent.setup();
    const button = renderHeader();
    await openMenu(user, button);

    await user.click(screen.getByText('Outside the menu'));
    expect(screen.queryByText('Logout')).toBeNull();
  });

  it('closes on Escape and returns focus to the avatar button', async () => {
    const user = userEvent.setup();
    const button = renderHeader();
    await openMenu(user, button);
    screen.getByRole('link', { name: 'Profile' }).focus();

    await user.keyboard('{Escape}');
    expect(screen.queryByText('Logout')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('closes when the avatar button is clicked a second time', async () => {
    const user = userEvent.setup();
    const button = renderHeader();
    await openMenu(user, button);

    await user.click(button);
    expect(screen.queryByText('Logout')).toBeNull();
  });

  it('stays open after a theme is picked inside the menu', async () => {
    const user = userEvent.setup();
    const button = renderHeader();
    await openMenu(user, button);

    await user.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(screen.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Logout')).toBeInTheDocument();
  });

  it('closes when Profile is chosen', async () => {
    const user = userEvent.setup();
    const button = renderHeader();
    await openMenu(user, button);

    await user.click(screen.getByRole('link', { name: 'Profile' }));
    expect(screen.queryByText('Logout')).toBeNull();
  });
});

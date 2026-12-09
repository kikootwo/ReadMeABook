/**
 * Component: Indexer Management Tests
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IndexerManagement } from '@/components/admin/indexers/IndexerManagement';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/utils/api', () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock('@/components/admin/indexers/IndexerConfigModal', () => ({
  IndexerConfigModal: ({ isOpen, mode, indexer, initialConfig, onSave, onClose }: any) => {
    if (!isOpen) return null;
    const priority = initialConfig?.priority ? initialConfig.priority + 1 : 10;
    return (
      <div data-testid="indexer-config-modal">
        <div data-testid="modal-mode">{mode}</div>
        <button
          onClick={() =>
            onSave({
              id: indexer.id,
              name: indexer.name,
              priority,
              seedingTimeMinutes: 0,
              rssEnabled: true,
              categories: [3030],
            })
          }
        >
          Save
        </button>
        <button onClick={onClose}>Close</button>
      </div>
    );
  },
}));

describe('IndexerManagement', () => {
  const emptyIndexers: any[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchWithAuthMock.mockReset();
  });

  it('fetches indexers in wizard mode and adds a configuration', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        indexers: [
          { id: 1, name: 'IndexerA', protocol: 'torrent', supportsRss: true },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const onIndexersChange = vi.fn();

    render(
      <IndexerManagement
        prowlarrUrl="http://prowlarr.local"
        prowlarrApiKey="apikey"
        mode="wizard"
        initialIndexers={emptyIndexers}
        onIndexersChange={onIndexersChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Fetch Indexers' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/setup/test-prowlarr', expect.any(Object));
    });

    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    // The list renders after the response is parsed: wait for it, not just for the request
    expect(await screen.findByText('IndexerA')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      const lastCall = onIndexersChange.mock.calls.at(-1)?.[0] as any[] | undefined;
      expect(lastCall).toHaveLength(1);
      expect(lastCall?.[0]).toMatchObject({ id: 1, name: 'IndexerA' });
    });

    expect(screen.getByText('Configured Indexers (1)')).toBeInTheDocument();
  });

  it('uses authenticated fetch in settings mode', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        indexers: [
          { id: 2, name: 'IndexerB', protocol: 'torrent', supportsRss: false },
        ],
      }),
    });

    render(
      <IndexerManagement
        prowlarrUrl="http://prowlarr.local"
        prowlarrApiKey="apikey"
        mode="settings"
        initialIndexers={emptyIndexers}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Fetch Indexers' }));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/api/admin/settings/test-prowlarr',
        expect.objectContaining({ method: 'POST' })
      );
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await screen.findByText('IndexerB')).toBeInTheDocument();
  });

  it('removes a configured indexer after confirmation', async () => {
    const onIndexersChange = vi.fn();

    render(
      <IndexerManagement
        prowlarrUrl="http://prowlarr.local"
        prowlarrApiKey="apikey"
        mode="settings"
        initialIndexers={[
          {
            id: 5,
            name: 'ConfiguredIndexer',
            priority: 10,
            seedingTimeMinutes: 0,
            rssEnabled: true,
            categories: [3030],
          },
        ]}
        onIndexersChange={onIndexersChange}
      />
    );

    fireEvent.click(screen.getByTitle('Delete indexer'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Indexer' }));

    await waitFor(() => {
      const lastCall = onIndexersChange.mock.calls.at(-1)?.[0] as any[] | undefined;
      expect(lastCall).toHaveLength(0);
    });

    expect(screen.getByText('Configured Indexers (0)')).toBeInTheDocument();
  });

  it('wizard: a fetch that finds a Newznab server after Prowlarr clears the configured list and says so', async () => {
    const answer = (body: unknown) => ({ ok: true, json: async () => ({ success: true, ...(body as object) }) });
    const fetchMock = vi.fn().mockResolvedValue(answer({ serverType: 'prowlarr', indexers: [{ id: 4, name: 'Tracker', protocol: 'torrent', supportsRss: true }] }));
    vi.stubGlobal('fetch', fetchMock);
    const onIndexersChange = vi.fn();
    const configured = [{ id: 4, name: 'Tracker', protocol: 'torrent', priority: 10, rssEnabled: true, audiobookCategories: [3030], ebookCategories: [] }];

    render(<IndexerManagement prowlarrUrl="http://p.invalid:9696" prowlarrApiKey="k" mode="wizard" initialIndexers={configured} onIndexersChange={onIndexersChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Indexers' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Newznab server detected (Usenet only)')).not.toBeInTheDocument();
    expect(onIndexersChange).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(answer({ serverType: 'newznab', serverName: 'Invented Hydra', indexers: [{ id: 1, name: 'Invented Hydra', protocol: 'usenet', supportsRss: true }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Indexers' }));
    expect(await screen.findByText('Newznab server detected (Usenet only)')).toBeInTheDocument();
    expect(screen.getByText(/The server type changed, so the configured indexers were removed/)).toBeInTheDocument();
    expect(onIndexersChange).toHaveBeenLastCalledWith([]);
    expect(screen.getByText('Configured Indexers (0)')).toBeInTheDocument();
  });

  it('wizard: a Newznab fetch drops kept entries that are not its one indexer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, serverType: 'newznab', indexers: [{ id: 1, name: 'Invented Hydra', protocol: 'usenet', supportsRss: true }] }),
    }));
    const onIndexersChange = vi.fn();
    const configured = [
      { id: 3, name: 'Some Prowlarr Indexer', protocol: 'torrent', priority: 10, rssEnabled: true, audiobookCategories: [3030], ebookCategories: [] },
      { id: 1, name: 'Invented Hydra', protocol: 'usenet', priority: 10, rssEnabled: true, audiobookCategories: [3030], ebookCategories: [] },
    ];

    render(<IndexerManagement prowlarrUrl="http://h.invalid:5076" prowlarrApiKey="k" mode="wizard" initialIndexers={configured} onIndexersChange={onIndexersChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Indexers' }));
    await screen.findByText('Newznab server detected (Usenet only)');
    expect(onIndexersChange).toHaveBeenLastCalledWith([configured[1]]);
  });
});

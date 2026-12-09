/**
 * Component: Admin Settings Indexers Tab - Newznab server (hint, type change, test message)
 * Documentation: documentation/settings-pages.md
 */

// @vitest-environment jsdom

import React, { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SavedIndexerConfig, Settings } from '@/app/admin/settings/lib/types';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/utils/api', () => ({ fetchWithAuth: fetchWithAuthMock }));

const HINT = 'A Newznab server (one indexer, or NZBHydra2) also works here, for Usenet only.';
const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
const savedIndexer = { id: 7, name: 'Tracker', protocol: 'torrent', priority: 10, rssEnabled: false, audiobookCategories: [3030], ebookCategories: [] };
const newznabTest = { success: true, serverType: 'newznab', serverName: 'Invented Hydra', indexers: [{ id: 1, name: 'Invented Hydra', protocol: 'usenet', supportsRss: true }] };
const prowlarrTest = { success: true, serverType: 'prowlarr', indexers: [{ id: 7, name: 'Tracker', protocol: 'torrent', supportsRss: true }] };

function route(testBody: unknown, clients: unknown[]) {
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    if (url === '/api/admin/settings/test-prowlarr') return json(testBody);
    if (url === '/api/admin/settings/download-clients') return json({ clients });
    return json({ success: true });
  });
}

const latest: { settings?: Settings; cleared: number } = { cleared: 0 };

async function renderTab(opts: { serverType?: 'prowlarr' | 'newznab'; indexersLoaded?: boolean; indexers?: SavedIndexerConfig[] } = {}) {
  const { IndexersTab } = await import('@/app/admin/settings/tabs/IndexersTab/IndexersTab');
  const original = {
    prowlarr: { url: 'http://old-host.invalid:9696', apiKey: '••••••••', serverType: opts.serverType ?? 'prowlarr' },
    indexerOptions: { skipUnreleased: true },
  } as unknown as Settings;

  function Harness() {
    const [settings, setSettings] = useState(original);
    const [indexers, setIndexers] = useState<SavedIndexerConfig[]>(opts.indexers ?? [savedIndexer]);
    latest.settings = settings;
    return (
      <IndexersTab
        settings={settings}
        originalSettings={original}
        indexers={indexers}
        flagConfigs={[]}
        onChange={setSettings}
        onIndexersChange={setIndexers}
        onFlagConfigsChange={vi.fn()}
        onValidationChange={vi.fn()}
        onClearIndexers={() => {
          latest.cleared += 1;
          setIndexers([]);
        }}
        indexersLoaded={opts.indexersLoaded ?? true}
      />
    );
  }
  render(<Harness />);
}

const changeUrl = (value: string) => fireEvent.change(screen.getByPlaceholderText('http://localhost:9696'), { target: { value } });

describe('Indexers tab with a Newznab server', () => {
  beforeEach(() => {
    vi.resetModules();
    fetchWithAuthMock.mockReset();
    latest.settings = undefined;
    latest.cleared = 0;
  });

  it('shows exactly one hint line under the URL and keeps the Prowlarr labels', async () => {
    route(prowlarrTest, []);
    await renderTab();
    expect(screen.getAllByText(HINT)).toHaveLength(1);
    expect(screen.getByText('Prowlarr Server URL')).toBeInTheDocument();
    expect(screen.getByText('Prowlarr API Key')).toBeInTheDocument();
  });

  it('names the Newznab server and says searches find nothing until a Usenet client is added', async () => {
    route(newznabTest, [{ type: 'qbittorrent', enabled: true }, { type: 'sabnzbd', enabled: false }]);
    await renderTab({ indexers: [] });
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(
      await screen.findByText(
        'Connected to a Newznab server (Invented Hydra), Usenet only. Found 1 indexer. Searches find nothing until a Usenet client (SABnzbd or NZBGet) is added under Download Client'
      )
    ).toBeInTheDocument();
    expect(latest.settings!.prowlarr.redetect).toBe(true);
  });

  it('leaves the Usenet line out when an enabled Usenet client exists', async () => {
    route(newznabTest, [{ type: 'nzbget', enabled: true }]);
    await renderTab({ indexers: [] });
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(await screen.findByText('Connected to a Newznab server (Invented Hydra), Usenet only. Found 1 indexer')).toBeInTheDocument();
  });

  it('clears the saved indexers on a type change even when "Keep saved indexers" was chosen', async () => {
    route(newznabTest, [{ type: 'sabnzbd', enabled: true }]);
    await renderTab({ indexersLoaded: false });
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep saved indexers' }));
    expect(await screen.findByText(/The server type changed, so the configured indexers were removed/)).toBeInTheDocument();
    expect(latest.cleared).toBe(1);
    expect(latest.settings!.prowlarr.redetect).toBe(true);
  });

  it('keeps the list and asks for no re-check when the test finds the saved type', async () => {
    route(prowlarrTest, []);
    await renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(await screen.findByText('Connected to Prowlarr. Found 1 indexers')).toBeInTheDocument();
    expect(latest.cleared).toBe(0);
    expect('redetect' in latest.settings!.prowlarr && latest.settings!.prowlarr.redetect !== undefined).toBe(false);
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/api/admin/settings/download-clients');
  });

  it('switching back to Prowlarr after a Newznab test drops the re-check', async () => {
    route(newznabTest, [{ type: 'sabnzbd', enabled: true }]);
    await renderTab({ indexers: [] });
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await screen.findByText(/Connected to a Newznab server/);
    await waitFor(() => expect(latest.settings!.prowlarr.redetect).toBe(true));

    // The admin adds the Newznab indexer, then points the URL back at Prowlarr
    fireEvent.click(screen.getByRole('button', { name: 'Fetch Indexers' }));
    expect(await screen.findByText('Newznab server detected (Usenet only)')).toBeInTheDocument();
    route(prowlarrTest, []);
    changeUrl('http://old-host.invalid:9696');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await screen.findByText('Connected to Prowlarr. Found 1 indexers');
    expect(latest.settings!.prowlarr.redetect).toBeUndefined();
  });

  it('a test that finds the other type leaves nothing of the old server\'s available list to add', async () => {
    const prowlarrList = { success: true, serverType: 'prowlarr', indexers: [{ id: 3, name: 'Alpha Tracker', protocol: 'torrent', supportsRss: true }, { id: 5, name: 'Beta Tracker', protocol: 'torrent', supportsRss: true }] };
    route(prowlarrList, []);
    await renderTab({ indexers: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Fetch Indexers' }));
    expect(await screen.findByText('Beta Tracker')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add' })).toHaveLength(2);

    route(newznabTest, [{ type: 'sabnzbd', enabled: true }]);
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await screen.findByText(/^Connected to a Newznab server/);
    expect(screen.queryByText('Alpha Tracker')).not.toBeInTheDocument();
    expect(screen.queryByText('Beta Tracker')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();

    // Fetching from the Newznab server offers its one indexer
    fireEvent.click(screen.getByRole('button', { name: 'Fetch Indexers' }));
    expect(await screen.findByText('Newznab server detected (Usenet only)')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add' })).toHaveLength(1);
  });

  it('keeps an edit made while the test runs', async () => {
    let answer!: (body: unknown) => void;
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/settings/test-prowlarr') return new Promise((resolve) => { answer = (body) => resolve(json(body)); });
      if (url === '/api/admin/settings/download-clients') return json({ clients: [{ type: 'sabnzbd', enabled: true }] });
      return json({ success: true });
    });
    await renderTab({ indexers: [] });
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    fireEvent.click(screen.getByLabelText('Skip unreleased books in automatic searches'));
    answer(newznabTest);

    await screen.findByText(/^Connected to a Newznab server/);
    expect(latest.settings!.prowlarr.redetect).toBe(true);
    expect(latest.settings!.indexerOptions.skipUnreleased).toBe(false);
  });

  it('the detected line goes when the address or key is edited', async () => {
    route(newznabTest, [{ type: 'sabnzbd', enabled: true }]);
    await renderTab({ indexers: [] });
    changeUrl('http://hydra.invalid:5076');
    fireEvent.click(screen.getByRole('button', { name: 'Fetch Indexers' }));
    expect(await screen.findByText('Newznab server detected (Usenet only)')).toBeInTheDocument();
    changeUrl('http://other-hydra.invalid:5076');
    expect(screen.queryByText('Newznab server detected (Usenet only)')).not.toBeInTheDocument();
  });
});

/**
 * Component: Admin Settings Indexers Tab - saving across a server type change (real page and tab UI)
 * Documentation: documentation/settings-pages.md
 *
 * The real settings page, Indexers tab and indexer management UI with every request answered here:
 * an unconfirmed save can be saved again, a save that clears the stored list says so and loads
 * the list once, and an edit made while a save runs is kept.
 */

// @vitest-environment jsdom

import React from 'react';
import path from 'path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setMockUrl } from '../helpers/mock-next-url-history';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/utils/api', () => ({ fetchWithAuth: fetchWithAuthMock }));
interface ModalProps {
  isOpen: boolean;
  indexer: { id: number; name: string; protocol: string };
  onSave: (config: Record<string, unknown>) => void;
  onClose: () => void;
}
vi.mock('@/components/admin/indexers/IndexerConfigModal', () => ({
  IndexerConfigModal: ({ isOpen, indexer, onSave, onClose }: ModalProps) =>
    isOpen ? (
      <button
        type="button"
        onClick={() => {
          onSave({ id: indexer.id, name: indexer.name, protocol: indexer.protocol, priority: 10, rssEnabled: true, audiobookCategories: [3030], ebookCategories: [] });
          onClose();
        }}
      >
        Save Indexer
      </button>
    ) : null,
}));

const UNCONFIRMED = 'Settings saved, but the server did not answer, so its type was not checked. Test the connection, then save again.';
const NEWZNAB_TEST = { success: true, serverType: 'newznab', serverName: 'Invented Hydra', indexers: [{ id: 1, name: 'Invented Hydra', protocol: 'usenet', supportsRss: true }] };
const PROWLARR_TEST = { success: true, serverType: 'prowlarr', indexers: [{ id: 7, name: 'Tracker', protocol: 'torrent', supportsRss: true }] };
const TRACKER = { id: 7, name: 'Tracker', protocol: 'torrent', priority: 10, rssEnabled: false, audiobookCategories: [3030], ebookCategories: [], enabled: true };

const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

interface Bridge {
  savedList: unknown[] | null; // null: the saved-list GET fails
  testBody: unknown;
  saveAnswers: unknown[];
  holdSave: Promise<void> | null;
  listGets: number;
  serverPuts: Record<string, unknown>[];
  indexerPuts: Record<string, unknown>[];
}
const bridge: Bridge = { savedList: [], testBody: NEWZNAB_TEST, saveAnswers: [], holdSave: null, listGets: 0, serverPuts: [], indexerPuts: [] };

function installBridge() {
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    switch (url) {
      case '/api/admin/settings':
        return json({
          backendMode: 'plex',
          hasLocalUsers: true,
          audibleRegion: 'us',
          audibleLanguageFilter: false,
          prowlarr: { url: 'http://old-host.invalid:9696', apiKey: '••••••••', serverType: 'prowlarr' },
          indexerOptions: { skipUnreleased: true },
        });
      case '/api/admin/settings/test-prowlarr':
        return json(bridge.testBody);
      case '/api/admin/settings/download-clients':
        return json({ clients: [{ type: 'sabnzbd', enabled: true }] });
      case '/api/admin/settings/prowlarr/indexers':
        if (init?.method === 'PUT') {
          bridge.indexerPuts.push(body);
          return json({ success: true });
        }
        bridge.listGets += 1;
        return bridge.savedList ? json({ success: true, indexers: bridge.savedList, flagConfigs: [] }) : json({ success: false }, false);
      case '/api/admin/settings/prowlarr':
        bridge.serverPuts.push(body);
        if (bridge.holdSave) await bridge.holdSave;
        return json({ success: true, ...(bridge.saveAnswers.shift() as object) });
      default:
        return json({ success: true });
    }
  });
}

async function openIndexersTab() {
  vi.doMock(path.resolve('src/app/admin/settings/tabs/LibraryTab/LibraryTab.tsx'), () => ({ LibraryTab: () => <div>Library Tab</div> }));
  const { default: AdminSettings } = await import('@/app/admin/settings/page');
  render(<AdminSettings />);
  fireEvent.click(await screen.findByRole('button', { name: /Indexers/ }, { timeout: 5000 }));
  await waitFor(() => expect(bridge.listGets).toBeGreaterThan(0), { timeout: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const saveButton = () => screen.getByRole('button', { name: 'Save Settings' });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const changeUrl = (value: string) => fireEvent.change(screen.getByPlaceholderText('http://localhost:9696'), { target: { value } });

describe('Indexers tab saves across a server type change', () => {
  beforeEach(() => {
    vi.resetModules();
    setMockUrl('/admin/settings');
    fetchWithAuthMock.mockReset();
    Object.assign(bridge, { savedList: [], testBody: NEWZNAB_TEST, saveAnswers: [], holdSave: null, listGets: 0, serverPuts: [], indexerPuts: [] });
    installBridge();
  });

  it('after an unconfirmed save, Test leaves the list alone, Save stays enabled and the next save asks again', async () => {
    await openIndexersTab();
    changeUrl('http://hydra.invalid:5076');
    click('Test Connection');
    await screen.findByText(/^Connected to a Newznab server \(Invented Hydra\)/);
    click('Fetch Indexers');
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    click('Save Indexer');
    await screen.findByText('Configured Indexers (1)');

    bridge.saveAnswers.push({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: false, message: UNCONFIRMED });
    click('Save Settings');
    expect(await screen.findByText(UNCONFIRMED)).toBeInTheDocument();
    expect(bridge.serverPuts[0]).toMatchObject({ redetect: true });
    await waitFor(() => expect(saveButton()).toBeEnabled());

    // Testing again finds the Newznab server; the saved list is not read through the stored (Prowlarr) type
    const listGets = bridge.listGets;
    click('Test Connection');
    await screen.findByText(/^Connected to a Newznab server \(Invented Hydra\)/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bridge.listGets).toBe(listGets);
    expect(screen.queryByText(/Failed to load/)).not.toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    bridge.saveAnswers.push({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    expect(await screen.findByText('Settings saved successfully!')).toBeInTheDocument();
    expect(bridge.serverPuts[1]).toMatchObject({ redetect: true });
    // The list on screen belongs to the confirmed type: it is sent again, so the cleared store gets it back
    expect(bridge.indexerPuts).toHaveLength(2);
    expect((bridge.indexerPuts[1].indexers as { id: number }[]).map((indexer) => indexer.id)).toEqual([1]);
    // The earlier test message does not stay under the save confirmation
    expect(screen.queryByText(/^Connected to a Newznab server/)).not.toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeDisabled());
  });

  it('a save that clears the stored list while sending none says why and loads the list once', async () => {
    bridge.savedList = null;
    bridge.testBody = PROWLARR_TEST;
    await openIndexersTab();
    changeUrl('http://moved-host.invalid:9696');
    click('Test Connection');
    fireEvent.click(await screen.findByRole('button', { name: 'Keep saved indexers' }));
    await screen.findByText(/^Connected to Prowlarr/);

    bridge.savedList = [];
    bridge.saveAnswers.push({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: 'Settings saved.' });
    const before = bridge.listGets;
    click('Save Settings');
    expect(await screen.findByText(/^Settings saved\. The server type changed, so the configured indexers were removed/)).toBeInTheDocument();
    expect(bridge.indexerPuts).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bridge.listGets - before).toBe(1);
    expect(screen.queryByText('Settings saved successfully!')).not.toBeInTheDocument();
  });

  it('keeps an edit made while the save runs', async () => {
    bridge.savedList = [TRACKER];
    bridge.testBody = PROWLARR_TEST;
    await openIndexersTab();
    const skipUnreleased = screen.getByLabelText('Skip unreleased books in automatic searches') as HTMLInputElement;
    fireEvent.click(skipUnreleased);
    expect(skipUnreleased.checked).toBe(false);

    let release!: () => void;
    bridge.holdSave = new Promise((resolve) => { release = resolve; });
    bridge.saveAnswers.push({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    await waitFor(() => expect(bridge.serverPuts).toHaveLength(1));
    fireEvent.click(skipUnreleased); // edited again while the save runs
    release();

    expect(await screen.findByText('Settings saved successfully!')).toBeInTheDocument();
    expect(skipUnreleased.checked).toBe(true);
    // The edit is not saved yet: Save stays enabled for it
    expect(saveButton()).toBeEnabled();
  });
});

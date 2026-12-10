/**
 * Component: Admin Settings Indexers Tab - saving across a server type change (real page and tab UI)
 * Documentation: documentation/settings-pages.md
 *
 * The real settings page, Indexers tab and indexer management UI with every request answered here:
 * an unconfirmed save can be saved again, a save that clears the stored list says so and loads
 * the list once, and an edit made while a save runs is kept. #661: a test answer counts only for
 * the address it tested, a pending re-check is an Indexers change only, and a test that ends
 * while a save runs keeps its message and its re-check.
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

const UNCONFIRMED = 'Settings saved, but the server did not answer, so its type was not checked. On the Indexers tab, test the connection, then save again.';
const SAVED_RELOAD_FAILED = 'Settings saved, but the indexer list could not be reloaded. On the Indexers tab, test the connection to reload it.';
const NEWZNAB_TEST = { success: true, serverType: 'newznab', serverName: 'Invented Hydra', indexers: [{ id: 1, name: 'Invented Hydra', protocol: 'usenet', supportsRss: true }] };
const PROWLARR_TEST = { success: true, serverType: 'prowlarr', indexers: [{ id: 7, name: 'Tracker', protocol: 'torrent', supportsRss: true }] };
const TRACKER = { id: 7, name: 'Tracker', protocol: 'torrent', priority: 10, rssEnabled: false, audiobookCategories: [3030], ebookCategories: [], enabled: true };

const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

interface Bridge {
  savedList: unknown[] | null; // null: the saved-list GET fails
  testBody: unknown;
  saveAnswers: unknown[];
  holdSave: Promise<void> | null;
  holdTest: Promise<void> | null;
  listGets: number;
  serverPuts: Record<string, unknown>[];
  indexerPuts: Record<string, unknown>[];
}
const bridge: Bridge = { savedList: [], testBody: NEWZNAB_TEST, saveAnswers: [], holdSave: null, holdTest: null, listGets: 0, serverPuts: [], indexerPuts: [] };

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
          downloadClient: { type: 'qbittorrent', url: '', username: '', password: '', disableSSLVerify: false, remotePathMappingEnabled: false, remotePath: '', localPath: '' },
          ebook: { annasArchiveEnabled: false, indexerSearchEnabled: false, baseUrl: '', flaresolverrUrl: '', preferredFormat: 'epub', autoGrabEnabled: true, kindleFixEnabled: false },
        });
      case '/api/admin/settings/test-prowlarr': {
        const answer = bridge.testBody;
        if (bridge.holdTest) await bridge.holdTest;
        return json(answer);
      }
      case '/api/admin/settings/download-clients':
        return json({ clients: [{ id: 'sab-1', type: 'sabnzbd', name: 'SABnzbd', url: 'http://sab.invalid:8080', enabled: true }] });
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const tab = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
/** A gate for a held request, and the function that lets it through */
function gate(): [Promise<void>, () => void] {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  return [held, open];
}

/** Test finds the Newznab server (Save enabled for the re-check), then a save the server cannot confirm */
async function unconfirmedSave() {
  await openIndexersTab();
  click('Test Connection');
  await screen.findByText(/^Connected to a Newznab server \(Invented Hydra\)/);
  bridge.saveAnswers.push({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: false, message: UNCONFIRMED });
  click('Save Settings');
  expect(await screen.findByText(UNCONFIRMED)).toBeInTheDocument();
  expect(bridge.serverPuts[0]).toMatchObject({ redetect: true });
  await waitFor(() => expect(saveButton()).toBeEnabled());
}

describe('Indexers tab saves across a server type change', () => {
  beforeEach(() => {
    vi.resetModules();
    setMockUrl('/admin/settings');
    fetchWithAuthMock.mockReset();
    Object.assign(bridge, { savedList: [], testBody: NEWZNAB_TEST, saveAnswers: [], holdSave: null, holdTest: null, listGets: 0, serverPuts: [], indexerPuts: [] });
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

  it('#661: a test answer that arrives after the address was edited is ignored', async () => {
    await openIndexersTab();
    changeUrl('http://hydra.invalid:5076');
    const [held, open] = gate();
    bridge.holdTest = held;
    click('Test Connection');
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => url === '/api/admin/settings/test-prowlarr')).toBe(true));
    changeUrl('http://edited.invalid:5076'); // edited while the test runs
    open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Test Connection' })).toBeEnabled());
    await settle();

    // Neither the result nor the server type it found counts for the edited address
    expect(screen.queryByText(/^Connected to a Newznab server/)).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(screen.getByText('Please test the Prowlarr connection before saving')).toBeInTheDocument();
  });

  it('#661: after an unconfirmed save, Download Client shows no unsaved change and Indexers keeps it', async () => {
    await unconfirmedSave();
    tab(/Download Client/);
    await screen.findByRole('heading', { name: 'Download Clients' });
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByText('Please test the connection before saving')).not.toBeInTheDocument();

    tab(/Indexers/);
    await screen.findByRole('heading', { name: 'Indexer Configuration' });
    await settle();
    expect(saveButton()).toBeEnabled();
    bridge.saveAnswers.push({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    await waitFor(() => expect(bridge.serverPuts).toHaveLength(2));
    expect(bridge.serverPuts[1]).toMatchObject({ redetect: true });
  });

  it('#661: saving the E-book tab after an unconfirmed save leaves Save enabled on Indexers', async () => {
    await unconfirmedSave();
    tab(/E-book Sidecar/);
    click('Save E-book Sidecar Settings');
    expect(await screen.findByText('E-book sidecar settings saved successfully!')).toBeInTheDocument();

    tab(/Indexers/);
    await screen.findByRole('heading', { name: 'Indexer Configuration' });
    await settle();
    expect(saveButton()).toBeEnabled();
  });

  it('#661: a test that ends while a save runs keeps its message after the save', async () => {
    bridge.savedList = [TRACKER];
    bridge.testBody = PROWLARR_TEST;
    await openIndexersTab();
    fireEvent.click(screen.getByLabelText('Skip unreleased books in automatic searches'));
    const [held, open] = gate();
    bridge.holdSave = held;
    bridge.saveAnswers.push({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    await waitFor(() => expect(bridge.serverPuts).toHaveLength(1));
    click('Test Connection');
    await screen.findByText(/^Connected to Prowlarr\. Found 1 indexers/);
    open();

    expect(await screen.findByText('Settings saved successfully!')).toBeInTheDocument();
    await settle();
    expect(screen.getByText(/^Connected to Prowlarr\. Found 1 indexers/)).toBeInTheDocument();
  });

  it('#661: a test answer that arrives after a save ended is shown', async () => {
    bridge.savedList = [TRACKER];
    bridge.testBody = PROWLARR_TEST;
    await openIndexersTab();
    fireEvent.click(screen.getByLabelText('Skip unreleased books in automatic searches'));
    const [held, open] = gate();
    bridge.holdTest = held;
    click('Test Connection');
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => url === '/api/admin/settings/test-prowlarr')).toBe(true));
    bridge.saveAnswers.push({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    expect(await screen.findByText('Settings saved successfully!')).toBeInTheDocument();
    open();

    expect(await screen.findByText(/^Connected to Prowlarr\. Found 1 indexers/)).toBeInTheDocument();
  });

  it('#661: a re-check set by a test that ends while a save runs survives the confirmed save', async () => {
    await openIndexersTab();
    fireEvent.click(screen.getByLabelText('Skip unreleased books in automatic searches'));
    const [held, open] = gate();
    bridge.holdSave = held;
    bridge.saveAnswers.push({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    await waitFor(() => expect(bridge.serverPuts).toHaveLength(1));
    expect(bridge.serverPuts[0].redetect).toBeUndefined();
    click('Test Connection'); // finds the Newznab server while the save runs
    await screen.findByText(/^Connected to a Newznab server \(Invented Hydra\)/);
    open();

    expect(await screen.findByText('Settings saved successfully!')).toBeInTheDocument();
    await settle();
    // The re-check is still pending: Save stays enabled and the next save asks the server again
    expect(saveButton()).toBeEnabled();
    bridge.saveAnswers.push({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    await waitFor(() => expect(bridge.serverPuts).toHaveLength(2));
    expect(bridge.serverPuts[1]).toMatchObject({ redetect: true });
  });

  it('#661: a save that clears the stored list reports a failed reload of it', async () => {
    bridge.savedList = [];
    bridge.testBody = PROWLARR_TEST;
    await openIndexersTab();
    fireEvent.click(screen.getByLabelText('Skip unreleased books in automatic searches'));
    bridge.savedList = null; // the reload after the save fails
    bridge.saveAnswers.push({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    expect(await screen.findByText(SAVED_RELOAD_FAILED)).toBeInTheDocument();
    await settle();
    expect(screen.queryByText(/^Settings saved\. The server type changed/)).not.toBeInTheDocument();
  });

  it('#664: a failed reload after a save that cleared the list says the save worked, in one message a good test clears', async () => {
    bridge.savedList = [];
    bridge.testBody = PROWLARR_TEST;
    await openIndexersTab();
    fireEvent.click(screen.getByLabelText('Skip unreleased books in automatic searches'));
    bridge.savedList = null; // the reload after the save fails
    bridge.saveAnswers.push({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: 'Settings saved.' });
    click('Save Settings');
    expect(await screen.findByText(SAVED_RELOAD_FAILED)).toBeInTheDocument();
    await settle();
    // One message: no separate load-failure banner beside it
    expect(screen.queryByText(/Failed to load/)).not.toBeInTheDocument();

    // It still counts as a load failure: a successful connection test clears it
    bridge.savedList = [TRACKER];
    click('Test Connection');
    await screen.findByText(/^Connected to Prowlarr/);
    await waitFor(() => expect(screen.queryByText(SAVED_RELOAD_FAILED)).not.toBeInTheDocument());
  });
});

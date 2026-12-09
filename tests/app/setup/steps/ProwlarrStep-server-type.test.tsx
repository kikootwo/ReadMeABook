/**
 * Component: Setup Prowlarr Step - indexer server type across Next and Back (real indexer UI)
 * Documentation: documentation/setup-wizard.md
 */

// @vitest-environment jsdom

import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

const TYPE_NOTE = /The server type changed, so the configured indexers were removed/;
const SERVER_NOTE = 'Indexers from the previous server were removed; add indexers again from the list above.';
const DETECTED = 'Newznab server detected (Usenet only)';
const answer = (body: object) => ({ ok: true, json: async () => ({ success: true, ...body }) });
const newznab = (name: string) => answer({ serverType: 'newznab', serverName: name, indexers: [{ id: 1, name, protocol: 'usenet', supportsRss: true }] });
const prowlarr = answer({ serverType: 'prowlarr', indexers: [{ id: 1, name: 'Tracker', protocol: 'torrent', supportsRss: true }, { id: 2, name: 'Other Tracker', protocol: 'torrent', supportsRss: true }] });

const latest: { indexers: { id: number; name: string }[] } = { indexers: [] };

/** The setup page's state for this step; `onStep` false unmounts the step, as Next does */
async function renderWizard() {
  const { ProwlarrStep } = await import('@/app/setup/steps/ProwlarrStep');
  let setOnStep!: (on: boolean) => void;
  let setUrl!: (url: string) => void;
  function Harness() {
    const [onStep, setOn] = useState(true);
    const [state, setState] = useState({ prowlarrUrl: 'http://hydra.invalid:5076', prowlarrApiKey: 'k', prowlarrIndexers: [] as React.ComponentProps<typeof ProwlarrStep>['prowlarrIndexers'] });
    setOnStep = setOn;
    setUrl = (url) => setState((prev) => ({ ...prev, prowlarrUrl: url }));
    latest.indexers = state.prowlarrIndexers;
    if (!onStep) return <div>Download Client step</div>;
    return (
      <ProwlarrStep
        {...state}
        onUpdate={(field, value) => setState((prev) => ({ ...prev, [field]: value }))}
        onNext={() => setOn(false)}
        onBack={vi.fn()}
      />
    );
  }
  render(<Harness />);
  return {
    leave: () => act(() => setOnStep(false)),
    back: () => act(() => setOnStep(true)),
    setUrl: (url: string) => act(() => setUrl(url)),
  };
}

async function fetchAndAdd() {
  fireEvent.click(screen.getByRole('button', { name: /^(Fetch|Refresh) Indexers$/ }));
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add' }))[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Save Indexer' }));
}

describe('ProwlarrStep server type across Next and Back', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    latest.indexers = [];
  });

  it('a Newznab entry kept across Next and Back is removed by a Prowlarr fetch and cannot reach setup', async () => {
    const fetchMock = vi.fn().mockResolvedValue(newznab('Invented Hydra'));
    vi.stubGlobal('fetch', fetchMock);
    const wizard = await renderWizard();
    await fetchAndAdd();
    await screen.findByText('Configured Indexers (1)');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Download Client step')).toBeInTheDocument();

    wizard.back();
    expect(await screen.findByText('Configured Indexers (1)')).toBeInTheDocument();
    wizard.setUrl('http://prowlarr.invalid:9696');
    fetchMock.mockResolvedValue(prowlarr);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Indexers' }));

    expect(await screen.findByText(TYPE_NOTE)).toBeInTheDocument();
    expect(screen.getByText('Configured Indexers (0)')).toBeInTheDocument();
    await waitFor(() => expect(latest.indexers).toEqual([]));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Please add at least one indexer')).toBeInTheDocument();
  });

  it('a Prowlarr entry kept across Next and Back is removed by a Newznab fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(prowlarr);
    vi.stubGlobal('fetch', fetchMock);
    const wizard = await renderWizard();
    wizard.setUrl('http://prowlarr.invalid:9696');
    await fetchAndAdd();
    await screen.findByText('Configured Indexers (1)');
    wizard.leave();
    wizard.back();

    wizard.setUrl('http://hydra.invalid:5076');
    fetchMock.mockResolvedValue(newznab('Tracker')); // same id and name as the Prowlarr entry
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh Indexers' }));
    expect(await screen.findByText(TYPE_NOTE)).toBeInTheDocument();
    await waitFor(() => expect(latest.indexers).toEqual([]));
  });

  it('one Newznab server, then another: the entry goes without saying the type changed, and the notes go when they no longer apply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(newznab('Hydra One'));
    vi.stubGlobal('fetch', fetchMock);
    const wizard = await renderWizard();
    await fetchAndAdd();
    await screen.findByText('Configured Indexers (1)');

    wizard.setUrl('http://hydra-two.invalid:5076');
    fetchMock.mockResolvedValue(newznab('Hydra Two'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Indexers' }));
    expect(await screen.findByText(SERVER_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(TYPE_NOTE)).not.toBeInTheDocument();
    expect(screen.getByText(DETECTED)).toBeInTheDocument();

    // Adding an indexer again removes the note
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Indexer' }));
    await screen.findByText('Configured Indexers (1)');
    expect(screen.queryByText(SERVER_NOTE)).not.toBeInTheDocument();

    // Editing the address removes the detected line
    wizard.setUrl('http://hydra-three.invalid:5076');
    await waitFor(() => expect(screen.queryByText(DETECTED)).not.toBeInTheDocument());
  });

  it('the type-changed note goes when the address is edited', async () => {
    const fetchMock = vi.fn().mockResolvedValue(newznab('Invented Hydra'));
    vi.stubGlobal('fetch', fetchMock);
    const wizard = await renderWizard();
    await fetchAndAdd();
    await screen.findByText('Configured Indexers (1)');
    wizard.setUrl('http://prowlarr.invalid:9696');
    fetchMock.mockResolvedValue(prowlarr);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Indexers' }));
    expect(await screen.findByText(TYPE_NOTE)).toBeInTheDocument();
    wizard.setUrl('http://prowlarr-two.invalid:9696');
    await waitFor(() => expect(screen.queryByText(TYPE_NOTE)).not.toBeInTheDocument());
  });
});

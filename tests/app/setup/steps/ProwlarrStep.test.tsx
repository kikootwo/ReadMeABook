/**
 * Component: Setup Prowlarr Step Tests
 * Documentation: documentation/setup-wizard.md
 */

// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const indexersMock = [
  {
    id: 1,
    name: 'Indexer',
    priority: 10,
    seedingTimeMinutes: 0,
    ratioLimit: 1.5,
    rssEnabled: true,
    categories: [],
  },
];

vi.mock('@/components/admin/indexers/IndexerManagement', () => ({
  IndexerManagement: ({ onIndexersChange }: { onIndexersChange: (indexers: any[]) => void }) => (
    <button type="button" onClick={() => onIndexersChange(indexersMock)}>
      Set Indexers
    </button>
  ),
}));

describe('ProwlarrStep', () => {
  it('shows validation errors when required fields are missing', async () => {
    const { ProwlarrStep } = await import('@/app/setup/steps/ProwlarrStep');
    const onNext = vi.fn();

    render(
      <ProwlarrStep
        prowlarrUrl=""
        prowlarrApiKey=""
        onUpdate={vi.fn()}
        onNext={onNext}
        onBack={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.getByText('Please enter Prowlarr URL and API key')).toBeInTheDocument();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('updates indexers and proceeds when valid', async () => {
    const { ProwlarrStep } = await import('@/app/setup/steps/ProwlarrStep');
    const onUpdate = vi.fn();
    const onNext = vi.fn();

    render(
      <ProwlarrStep
        prowlarrUrl="http://localhost:9696"
        prowlarrApiKey="key"
        onUpdate={onUpdate}
        onNext={onNext}
        onBack={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Set Indexers' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('prowlarrIndexers', indexersMock);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(onNext).toHaveBeenCalled();
  });

  it('shows the one Newznab hint under the URL and keeps the Prowlarr labels', async () => {
    const { ProwlarrStep } = await import('@/app/setup/steps/ProwlarrStep');

    render(
      <ProwlarrStep prowlarrUrl="" prowlarrApiKey="" prowlarrIndexers={[]} onUpdate={vi.fn()} onNext={vi.fn()} onBack={vi.fn()} />
    );

    expect(screen.getAllByText('A Newznab server (one indexer, or NZBHydra2) also works here, for Usenet only.')).toHaveLength(1);
    // Balanced lines: no single word left alone on the last line at narrow widths
    expect(screen.getByText(/^A Newznab server/)).toHaveClass('text-balance');
    expect(screen.getByRole('heading', { name: 'Configure Prowlarr' })).toBeInTheDocument();
    expect(screen.getByText('Prowlarr URL')).toBeInTheDocument();
    expect(screen.getByText('The URL where Prowlarr is running (include port)')).toBeInTheDocument();
  });
});

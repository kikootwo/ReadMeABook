/**
 * Component: Indexer Management Container
 * Documentation: documentation/frontend/components.md
 */

'use client';

import React, { useState, useEffect } from 'react';
import { Button } from '@/components/ui/Button';
import { IndexerCard } from './IndexerCard';
import { IndexerConfigModal } from './IndexerConfigModal';
import { AvailableIndexerRow } from './AvailableIndexerRow';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { fetchWithAuth } from '@/lib/utils/api';
import type { IndexerServerType } from '@/lib/utils/indexer-server-type';

const TYPE_CHANGED_NOTE =
  'The server type changed, so the configured indexers were removed (their IDs belong to the other server). Add indexers again from the list above.';
/** Wizard: same type, another server (e.g. one Newznab server, then another) */
const SERVER_CHANGED_NOTE = 'Indexers from the previous server were removed; add indexers again from the list above.';

interface ProwlarrIndexer {
  id: number;
  name: string;
  protocol: string;
  supportsRss: boolean;
}

interface SavedIndexerConfig {
  id: number;
  name: string;
  protocol: string;
  priority: number;
  seedingTimeMinutes?: number; // Torrents only
  ratioLimit?: number; // Torrents only (0 = no ratio requirement)
  removeAfterProcessing?: boolean; // Usenet only
  rssEnabled: boolean;
  audiobookCategories: number[]; // Categories for audiobook searches
  ebookCategories: number[]; // Categories for ebook searches
  serverType?: IndexerServerType; // Wizard: the server type the entry was added from (kept across Next and Back)
}

interface IndexerManagementProps {
  prowlarrUrl: string;
  prowlarrApiKey: string;
  mode: 'wizard' | 'settings';
  initialIndexers?: SavedIndexerConfig[];
  onIndexersChange?: (indexers: SavedIndexerConfig[]) => void;
  /** When set, adding/editing/removing is disabled and this note is shown (fetching stays available). */
  lockedReason?: string;
  /** Called after the available indexers were fetched from Prowlarr. */
  onIndexersFetched?: () => void;
  /**
   * Settings: the page decides what a server type change clears; returns true when it cleared
   * the list. Unset (wizard): a fetch that finds another type than the last one clears it here.
   */
  onServerTypeFetched?: (serverType: IndexerServerType) => boolean;
  /** Settings: the type the configured list belongs to; a list fetched from the other type is not offered */
  serverType?: IndexerServerType;
}

export function IndexerManagement({
  prowlarrUrl,
  prowlarrApiKey,
  mode,
  initialIndexers = [],
  onIndexersChange,
  lockedReason,
  onIndexersFetched,
  onServerTypeFetched,
  serverType: listType,
}: IndexerManagementProps) {
  const [fetchedIndexers, setFetchedIndexers] = useState<ProwlarrIndexer[]>([]);
  const [configuredIndexers, setConfiguredIndexers] = useState<SavedIndexerConfig[]>(initialIndexers);
  const [modalState, setModalState] = useState<{
    isOpen: boolean;
    mode: 'add' | 'edit';
    indexer?: ProwlarrIndexer;
    currentConfig?: SavedIndexerConfig;
  }>({ isOpen: false, mode: 'add' });
  const [deleteModalState, setDeleteModalState] = useState<{
    isOpen: boolean;
    indexerId?: number;
    indexerName?: string;
  }>({ isOpen: false });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchedType, setFetchedType] = useState<IndexerServerType | null>(null);
  // The URL and key the last fetch used: its notes describe that server only
  const [fetchedFor, setFetchedFor] = useState<{ url: string; apiKey: string } | null>(null);
  // Why the last fetch removed configured indexers; shown until indexers are added again (more than `kept`)
  const [clearNote, setClearNote] = useState<{ kind: 'type' | 'server'; kept: number } | null>(null);

  // Settings: a list fetched from a server of the other type has no live Add buttons (its IDs mean nothing there)
  const staleList = mode === 'settings' && !!listType && !!fetchedType && fetchedType !== listType;
  const availableIndexers = staleList ? [] : fetchedIndexers;

  // In settings mode, the parent fetches indexers asynchronously and passes them
  // as initialIndexers after mount. This effect picks up that late-arriving data.
  // Wizard mode doesn't need this — it initializes correctly via useState above.
  useEffect(() => {
    if (mode === 'settings') {
      setConfiguredIndexers(initialIndexers);
    }
  }, [initialIndexers, mode]);

  const fetchIndexers = async () => {
    const sent = { url: prowlarrUrl, apiKey: prowlarrApiKey };
    setLoading(true);
    setError(null);

    try {
      const endpoint = mode === 'wizard'
        ? '/api/setup/test-prowlarr'
        : '/api/admin/settings/test-prowlarr';

      // Use fetchWithAuth for settings mode (requires authentication)
      // Use plain fetch for wizard mode (no auth required)
      const response = mode === 'settings'
        ? await fetchWithAuth(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: prowlarrUrl,
              apiKey: prowlarrApiKey,
            }),
          })
        : await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: prowlarrUrl,
              apiKey: prowlarrApiKey,
            }),
          });

      const data = await response.json();

      if (!response.ok || !data.success) {
        throw new Error(data.error || 'Failed to fetch indexers');
      }

      const serverType: IndexerServerType = data.serverType === 'newznab' ? 'newznab' : 'prowlarr';
      const cleared = onServerTypeFetched
        ? (onServerTypeFetched(serverType) ? { kind: 'type' as const, kept: 0 } : null)
        : clearForFetch(serverType, data.indexers || []);
      setFetchedType(serverType);
      setFetchedFor(sent);
      setClearNote(cleared);
      setFetchedIndexers(data.indexers || []);
      // A cleared list must not be reloaded from the saved one
      if (!cleared) onIndexersFetched?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch indexers');
      setFetchedIndexers([]);
      setClearNote(null);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Wizard: indexer IDs mean nothing across server types. Entries of the other type (the type they
   * were added from, else the last fetch's) are removed, in both directions; a Newznab server (one
   * indexer) also drops entries that are not its indexer. Returns why anything was removed, or null.
   */
  const clearForFetch = (serverType: IndexerServerType, fetched: ProwlarrIndexer[]) => {
    const ofOtherType = (c: SavedIndexerConfig) => {
      const type = c.serverType ?? fetchedType;
      return !!type && type !== serverType;
    };
    const kept = configuredIndexers.filter((c) => !ofOtherType(c)
      && (serverType !== 'newznab' || fetched.some((f) => f.id === c.id && f.name === c.name)));
    if (kept.length === configuredIndexers.length) return null;
    setConfiguredIndexers(kept);
    onIndexersChange?.(kept);
    return { kind: configuredIndexers.some(ofOtherType) ? ('type' as const) : ('server' as const), kept: kept.length };
  };

  const openAddModal = (indexer: ProwlarrIndexer) => {
    setModalState({
      isOpen: true,
      mode: 'add',
      indexer,
    });
  };

  const openEditModal = (config: SavedIndexerConfig) => {
    // Find the full indexer info from fetched list
    const indexer = availableIndexers.find((idx) => idx.id === config.id);

    setModalState({
      isOpen: true,
      mode: 'edit',
      indexer: indexer || {
        id: config.id,
        name: config.name,
        protocol: config.protocol,
        supportsRss: config.rssEnabled,
      },
      currentConfig: config,
    });
  };

  const closeModal = () => {
    setModalState({ isOpen: false, mode: 'add' });
  };

  const handleSave = (saved: SavedIndexerConfig) => {
    // Wizard: the entry keeps the type it came from, so a later fetch of the other type removes it
    const type = (modalState.mode === 'edit' && modalState.currentConfig?.serverType) || fetchedType;
    const config = mode === 'wizard' && type ? { ...saved, serverType: type } : saved;
    let updated: SavedIndexerConfig[];
    if (modalState.mode === 'add') {
      updated = [...configuredIndexers, config];
    } else {
      updated = configuredIndexers.map((idx) =>
        idx.id === config.id ? config : idx
      );
    }
    setConfiguredIndexers(updated);
    onIndexersChange?.(updated);
  };

  const handleDelete = (id: number) => {
    const indexer = configuredIndexers.find((idx) => idx.id === id);
    if (!indexer) return;

    setDeleteModalState({
      isOpen: true,
      indexerId: id,
      indexerName: indexer.name,
    });
  };

  const confirmDelete = () => {
    if (deleteModalState.indexerId) {
      const updated = configuredIndexers.filter((idx) => idx.id !== deleteModalState.indexerId);
      setConfiguredIndexers(updated);
      onIndexersChange?.(updated);
    }
  };

  const isIndexerAdded = (id: number) => {
    return configuredIndexers.some((idx) => idx.id === id);
  };

  const sameConnection = !!fetchedFor && fetchedFor.url === prowlarrUrl && fetchedFor.apiKey === prowlarrApiKey;
  const showDetected = fetchedType === 'newznab' && sameConnection && !staleList && !error;
  const note = clearNote && sameConnection && !error && configuredIndexers.length <= clearNote.kept
    ? (clearNote.kind === 'type' ? TYPE_CHANGED_NOTE : SERVER_CHANGED_NOTE)
    : null;

  return (
    <div className="space-y-6">
      {/* Section 1: Available Indexers */}
      <div className="border-b border-gray-200 dark:border-gray-700 pb-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">
            Available Indexers
          </h3>
          <Button
            onClick={fetchIndexers}
            loading={loading}
            variant="outline"
            disabled={!prowlarrUrl || !prowlarrApiKey}
          >
            {configuredIndexers.length > 0 || availableIndexers.length > 0
              ? 'Refresh Indexers'
              : 'Fetch Indexers'}
          </Button>
        </div>

        {error && (
          <div className="mb-4 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-sm text-red-800 dark:text-red-200">
            {error}
          </div>
        )}

        {showDetected && (
          <p role="status" className="mb-4 text-sm font-medium text-gray-700 dark:text-gray-300">
            Newznab server detected (Usenet only)
          </p>
        )}

        {note && (
          <div role="status" className="mb-4 p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-sm text-amber-800 dark:text-amber-200">
            {note}
          </div>
        )}

        {lockedReason && (
          <div role="status" className="mb-4 p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-sm text-amber-800 dark:text-amber-200">
            {lockedReason}
          </div>
        )}

        <fieldset disabled={!!lockedReason} className="m-0 min-w-0 border-0 p-0">
        {availableIndexers.length > 0 && (
          <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden max-h-64 overflow-y-auto">
            {availableIndexers.map((indexer) => (
              <AvailableIndexerRow
                key={indexer.id}
                indexer={indexer}
                isAdded={isIndexerAdded(indexer.id)}
                onAdd={() => openAddModal(indexer)}
              />
            ))}
          </div>
        )}

        {!loading && availableIndexers.length === 0 && !error && (
          <div className="text-sm text-gray-500 dark:text-gray-400 py-6 text-center border border-dashed border-gray-300 dark:border-gray-600 rounded-lg">
            {prowlarrUrl && prowlarrApiKey
              ? 'Click "Fetch Indexers" to load available indexers from Prowlarr.'
              : 'Enter Prowlarr URL and API key above, then fetch indexers.'}
          </div>
        )}
        </fieldset>
      </div>

      {/* Section 2: Configured Indexers */}
      <fieldset disabled={!!lockedReason} className="m-0 min-w-0 border-0 p-0">
        <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">
          Configured Indexers ({configuredIndexers.length})
        </h3>

        {configuredIndexers.length === 0 ? (
          <div className="text-sm text-gray-500 dark:text-gray-400 py-8 text-center border border-dashed border-gray-300 dark:border-gray-600 rounded-lg">
            <p className="mb-2">No indexers configured yet</p>
            <p className="text-xs">
              Fetch indexers from Prowlarr and click "Add" to configure them.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {configuredIndexers.map((config) => (
              <IndexerCard
                key={config.id}
                indexer={{
                  id: config.id,
                  name: config.name,
                  protocol: config.protocol,
                }}
                onEdit={() => openEditModal(config)}
                onDelete={() => handleDelete(config.id)}
              />
            ))}
          </div>
        )}
      </fieldset>

      {/* Config Modal */}
      {modalState.isOpen && modalState.indexer && (
        <IndexerConfigModal
          isOpen={modalState.isOpen}
          onClose={closeModal}
          mode={modalState.mode}
          indexer={modalState.indexer}
          initialConfig={modalState.currentConfig}
          onSave={handleSave}
        />
      )}

      {/* Delete Confirmation Modal */}
      <DeleteConfirmModal
        isOpen={deleteModalState.isOpen}
        onClose={() => setDeleteModalState({ isOpen: false })}
        onConfirm={confirmDelete}
        indexerName={deleteModalState.indexerName || ''}
      />
    </div>
  );
}

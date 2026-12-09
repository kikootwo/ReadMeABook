/**
 * Component: Indexers Settings Tab - Custom Hook
 * Documentation: documentation/settings-pages.md
 */

'use client';

import { useState, useCallback } from 'react';
import { fetchWithAuth } from '@/lib/utils/api';
import { CLIENT_PROTOCOL_MAP, type DownloadClientType } from '@/lib/interfaces/download-client.interface';
import type { IndexerServerType } from '@/lib/utils/indexer-server-type';
import type { TestResult } from '../../lib/types';

/** Shown when a test finds the other server type and the configured indexers were removed */
export const SERVER_TYPE_CHANGED_TEXT =
  'The server type changed, so the configured indexers were removed (their IDs belong to the other server). Add indexers again, then save.';

interface UseIndexersSettingsProps {
  prowlarrUrl: string;
  prowlarrApiKey: string;
  originalProwlarrUrl: string;
  originalProwlarrApiKey: string;
  configuredIndexersCount: number;
  /** False when the saved list could not be loaded: its size is unknown, so assume it has entries. */
  indexersLoaded?: boolean;
  /** Saved server type (absent reads as Prowlarr) */
  savedServerType?: IndexerServerType;
  /** The last test found the other type: the configured list belongs to that type */
  redetect?: boolean;
  /** Record whether the save must ask the server to probe the type again */
  onRedetectChange?: (redetect: boolean) => void;
  onValidationChange: (isValid: boolean) => void;
  onRefreshIndexers?: () => Promise<void>;
  onClearIndexers: () => void;
  /** The saved settings object: a test message is shown only until the next save replaces it */
  savedSnapshot?: unknown;
}

const otherType = (type: IndexerServerType): IndexerServerType => (type === 'newznab' ? 'prowlarr' : 'newznab');

/** The server type the configured list belongs to: the saved one, or the other while a re-check is pending */
export const listServerType = (savedServerType: IndexerServerType = 'prowlarr', redetect = false): IndexerServerType =>
  redetect ? otherType(savedServerType) : savedServerType;

/** True when an enabled Usenet client is configured; null when the list can't be read */
async function hasUsenetClient(): Promise<boolean | null> {
  try {
    const response = await fetchWithAuth('/api/admin/settings/download-clients');
    if (!response.ok) return null;
    const { clients } = (await response.json()) as { clients?: { type: DownloadClientType; enabled: boolean }[] };
    return (clients ?? []).some((client) => client.enabled && CLIENT_PROTOCOL_MAP[client.type] === 'usenet');
  } catch {
    return null;
  }
}

/** "Connected to …" for a Newznab server (no trailing period, like the Prowlarr text) */
async function newznabConnectedText(serverName: string): Promise<string> {
  const text = `Connected to a Newznab server (${serverName}), Usenet only. Found 1 indexer`;
  return (await hasUsenetClient()) === false
    ? `${text}. Searches find nothing until a Usenet client (SABnzbd or NZBGet) is added under Download Client`
    : text;
}

export function useIndexersSettings({
  prowlarrUrl,
  prowlarrApiKey,
  originalProwlarrUrl,
  originalProwlarrApiKey,
  configuredIndexersCount,
  indexersLoaded = true,
  savedServerType = 'prowlarr',
  redetect = false,
  onRedetectChange,
  onValidationChange,
  onRefreshIndexers,
  onClearIndexers,
  savedSnapshot,
}: UseIndexersSettingsProps) {
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{ result: TestResult; snapshot: unknown } | null>(null);
  // A save replaces the saved snapshot: the earlier test message no longer describes what is on screen
  const testResult = tested && tested.snapshot === savedSnapshot ? tested.result : null;
  const setTestResult = (result: TestResult | null) => setTested(result && { result, snapshot: savedSnapshot });
  const [showConnectionChangeConfirm, setShowConnectionChangeConfirm] = useState(false);

  /**
   * Detect if the Prowlarr URL or API key has changed from the saved values.
   * A masked API key (starting with dots) means the user hasn't touched it.
   */
  const hasConnectionChanged = useCallback((): boolean => {
    const urlChanged = prowlarrUrl.trim() !== originalProwlarrUrl.trim();
    const apiKeyChanged = !prowlarrApiKey.startsWith('••••') &&
      prowlarrApiKey !== originalProwlarrApiKey;
    return urlChanged || apiKeyChanged;
  }, [prowlarrUrl, prowlarrApiKey, originalProwlarrUrl, originalProwlarrApiKey]);

  /**
   * A test (or an indexer fetch) found `serverType`. Indexer IDs mean nothing across types, so a
   * list that belongs to the other type is cleared, whatever the connection-change choice was.
   * The save asks the server to probe again when the type differs from the saved one; the
   * server decides by its own probe. Returns true when the list was cleared.
   */
  const applyServerType = useCallback((serverType: IndexerServerType): boolean => {
    const clear = serverType !== listServerType(savedServerType, redetect) && (configuredIndexersCount > 0 || !indexersLoaded);
    if (clear) onClearIndexers();
    onRedetectChange?.(serverType !== savedServerType);
    return clear;
  }, [redetect, savedServerType, configuredIndexersCount, indexersLoaded, onClearIndexers, onRedetectChange]);

  /**
   * Execute the actual Prowlarr connection test
   */
  const executeTest = async (shouldClearIndexers: boolean) => {
    setTesting(true);
    setTestResult(null);

    try {
      const response = await fetchWithAuth('/api/admin/settings/test-prowlarr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: prowlarrUrl,
          apiKey: prowlarrApiKey,
        }),
      });

      const data = await response.json();

      if (data.success) {
        onValidationChange(true);

        const serverType: IndexerServerType = data.serverType === 'newznab' ? 'newznab' : 'prowlarr';
        const typeCleared = applyServerType(serverType);
        const connected = serverType === 'newznab'
          ? await newznabConnectedText(data.serverName || data.indexers?.[0]?.name || 'unnamed')
          : `Connected to Prowlarr. Found ${data.indexers?.length || 0} indexers`;

        if (typeCleared) {
          setTestResult({ success: true, message: `${connected}. ${SERVER_TYPE_CHANGED_TEXT}` });
        } else if (shouldClearIndexers) {
          onClearIndexers();
          setTestResult({
            success: true,
            message: `${connected}. Previous indexer configurations have been removed — please re-add indexers from the new instance.`,
          });
        } else {
          // The saved list is read through the SAVED connection: with an unsaved new URL or key,
          // reloading would only hit the old address (and report a load failure)
          const connectionUnsaved = hasConnectionChanged();
          setTestResult({
            success: true,
            message: connected
              + (connectionUnsaved && !indexersLoaded ? '. Save to load your saved indexers from the new address.' : ''),
          });

          // Nor while the found type is not the saved one: the saved list is read as the saved type
          if (onRefreshIndexers && !connectionUnsaved && serverType === savedServerType) {
            await onRefreshIndexers();
          }
        }
      } else {
        onValidationChange(false);
        setTestResult({
          success: false,
          message: data.error || 'Connection failed',
        });
      }
    } catch (error) {
      onValidationChange(false);
      const errorMsg = error instanceof Error ? error.message : 'Failed to test connection';
      setTestResult({
        success: false,
        message: errorMsg,
      });
    } finally {
      setTesting(false);
    }
  };

  /**
   * Handle test connection click — shows confirmation if credentials changed
   * and there are (or may be: the list failed to load) configured indexers.
   */
  const testConnection = async () => {
    if (hasConnectionChanged() && (configuredIndexersCount > 0 || !indexersLoaded)) {
      setShowConnectionChangeConfirm(true);
      return;
    }

    await executeTest(false);
  };

  /**
   * User confirmed the credential change — proceed with test and clear indexers on success
   */
  const confirmConnectionChange = async () => {
    setShowConnectionChangeConfirm(false);
    await executeTest(true);
  };

  /**
   * Same Prowlarr at a new address: test it without clearing the saved indexers.
   * After saving, the page loads the list from the new address.
   */
  const keepIndexersOnConnectionChange = async () => {
    setShowConnectionChangeConfirm(false);
    await executeTest(false);
  };

  /**
   * User cancelled the credential change confirmation
   */
  const cancelConnectionChange = () => {
    setShowConnectionChangeConfirm(false);
  };

  return {
    testing,
    testResult,
    testConnection,
    showConnectionChangeConfirm,
    confirmConnectionChange,
    keepIndexersOnConnectionChange,
    cancelConnectionChange,
    configuredIndexersCount,
    applyServerType,
  };
}

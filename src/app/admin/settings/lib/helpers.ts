/**
 * Component: Admin Settings - Helper Functions
 * Documentation: documentation/settings-pages.md
 */

import { mutate } from 'swr';
import { fetchWithAuth } from '@/lib/utils/api';
import { PROVIDERS_KEY } from '@/lib/hooks/useExplicitMark';
import type { Settings, SettingsTab, SavedIndexerConfig, ProwlarrSettings } from './types';
import { parseServerType, type IndexerServerType } from '@/lib/utils/indexer-server-type';
import type { IndexerFlagConfig } from '@/lib/utils/ranking-algorithm';
import type { IndexerSavePlan } from './useConfiguredIndexers';
import { parseFilePlacement, placementConflict } from '@/lib/utils/library-placement';

/**
 * Converts JSON array string to comma-separated string for display
 */
export const parseArrayToCommaSeparated = (jsonStr: string): string => {
  try {
    const arr = JSON.parse(jsonStr);
    return Array.isArray(arr) ? arr.join(', ') : '';
  } catch {
    return '';
  }
};

/**
 * Throw for a failed save, using the route's own `error` message when it sends one
 * (e.g. which credential to re-enter), else the fallback.
 */
const throwUnlessOk = async (res: Response, fallback: string): Promise<void> => {
  if (res.ok) return;
  let message = fallback;
  try {
    const data = await res.json();
    if (typeof data?.error === 'string' && data.error) message = data.error;
  } catch {
    // Non-JSON error body: keep the fallback
  }
  throw new Error(message);
};

/**
 * Converts comma-separated string to JSON array string for storage
 */
export const parseCommaSeparatedToArray = (str: string): string => {
  if (!str || str.trim() === '') return '[]';
  const items = str.split(',').map(s => s.trim()).filter(s => s.length > 0);
  return JSON.stringify(items);
};

export interface SaveTabOptions {
  /**
   * Prowlarr tab: whether to PUT the indexer list and flags, and whether an
   * empty list is intended (see useConfiguredIndexers). Default: save, empty
   * not allowed.
   */
  indexerPlan?: IndexerSavePlan;
}

/** The indexer server save's answer (PUT /api/admin/settings/prowlarr) */
export interface IndexerServerSaved {
  serverType: IndexerServerType;
  indexersCleared: boolean;
  /** False when the server did not answer the type probe: `message` says what to do */
  serverTypeConfirmed: boolean;
  message: string;
}

export interface SaveTabResult {
  /** Indexers tab only */
  indexerServer?: IndexerServerSaved;
}

/**
 * PUT the indexer server URL and key. `redetect` (the last test found the other type) asks the
 * server to probe the type again; the server decides. Throws the route's own error text.
 */
const saveIndexerServer = async (prowlarr: ProwlarrSettings): Promise<IndexerServerSaved> => {
  const res = await fetchWithAuth('/api/admin/settings/prowlarr', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: prowlarr.url, apiKey: prowlarr.apiKey, ...(prowlarr.redetect ? { redetect: true } : {}) }),
  });
  await throwUnlessOk(res, 'Failed to save Prowlarr settings');
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    // No JSON body: the saved type is unknown, keep the one shown
  }
  return {
    serverType: data.serverType ? parseServerType(data.serverType) : (prowlarr.serverType ?? 'prowlarr'),
    indexersCleared: data.indexersCleared === true,
    serverTypeConfirmed: data.serverTypeConfirmed !== false,
    message: typeof data.message === 'string' ? data.message : '',
  };
};

/**
 * Settings as saved after an indexer server save: the stored type, and `redetect` only while
 * the server could not confirm the type (the next save asks again). `sentRedetect` false with
 * `redetect` set: a test that ended while the save ran found the type other than the one shown
 * then, so the re-check stays while that type is not the one now stored.
 */
export const withSavedServerType = (settings: Settings, saved: IndexerServerSaved, sentRedetect = settings.prowlarr.redetect === true): Settings => {
  const { redetect, ...prowlarr } = settings.prowlarr;
  const foundByLaterTest = (prowlarr.serverType ?? 'prowlarr') === 'newznab' ? 'prowlarr' : 'newznab';
  const keepRedetect = redetect === true && (sentRedetect ? !saved.serverTypeConfirmed : foundByLaterTest !== saved.serverType);
  return { ...settings, prowlarr: { ...prowlarr, serverType: saved.serverType, ...(keepRedetect ? { redetect: true } : {}) } };
};

/**
 * What is stored after a save: `redetect` is never stored, so a kept one stays an unsaved change
 * (Save stays enabled and the next save asks the server again)
 */
export const savedSnapshotOf = (settings: Settings): Settings => {
  const snapshot: Settings = JSON.parse(JSON.stringify(settings));
  delete snapshot.prowlarr.redetect;
  return snapshot;
};

/**
 * Saves settings for a specific tab
 */
export const saveTabSettings = async (
  activeTab: SettingsTab,
  settings: Settings,
  configuredIndexers: SavedIndexerConfig[],
  flagConfigs: IndexerFlagConfig[],
  options: SaveTabOptions = {}
): Promise<SaveTabResult> => {
  const result: SaveTabResult = {};
  switch (activeTab) {
    case 'library':
      // Save Audible region and language filter
      await fetchWithAuth('/api/admin/settings/audible', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ region: settings.audibleRegion, languageFilter: settings.audibleLanguageFilter }),
      }).then(res => {
        if (!res.ok) throw new Error('Failed to save Audible region settings');
      });

      // Save backend-specific settings
      if (settings.backendMode === 'plex') {
        await fetchWithAuth('/api/admin/settings/plex', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings.plex),
        }).then(res => {
          if (!res.ok) throw new Error('Failed to save Plex settings');
        });
      } else {
        await fetchWithAuth('/api/admin/settings/audiobookshelf', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings.audiobookshelf),
        }).then(res => {
          if (!res.ok) throw new Error('Failed to save Audiobookshelf settings');
        });
        void mutate(PROVIDERS_KEY); // the pages' Explicit mark flag (#542)
      }
      break;

    case 'auth':
      // Always save OIDC settings (including enabled/disabled state)
      const oidcPayload = {
        ...settings.oidc,
        allowedEmails: parseCommaSeparatedToArray(settings.oidc.allowedEmails),
        allowedUsernames: parseCommaSeparatedToArray(settings.oidc.allowedUsernames),
      };

      // OIDC and registration save independently: a refused OIDC save (e.g. the client
      // secret must be re-entered for a new issuer) does not skip the registration settings
      const authFailures: string[] = [];
      try {
        await fetchWithAuth('/api/admin/settings/oidc', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(oidcPayload),
        }).then(res => throwUnlessOk(res, 'Failed to save OIDC settings'));
      } catch (error) {
        authFailures.push(error instanceof Error ? error.message : 'Failed to save OIDC settings');
      }

      try {
        await fetchWithAuth('/api/admin/settings/registration', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings.registration),
        }).then(res => throwUnlessOk(res, 'Failed to save registration settings'));
      } catch (error) {
        authFailures.push(error instanceof Error ? error.message : 'Failed to save registration settings');
      }

      if (authFailures.length > 0) throw new Error(authFailures.join(' '));
      break;

    case 'prowlarr':
      // Save Prowlarr URL and API key (the server stores the type it detects)
      result.indexerServer = await saveIndexerServer(settings.prowlarr);

      // Save indexer configuration and flag configs only when the plan says so: never from a list
      // that failed to load, and not at all when nothing changed
      const indexerPlan = options.indexerPlan ?? { saveIndexers: true, allowEmpty: false, saveFlags: true };
      if (indexerPlan.saveIndexers) {
        const indexersForSave = configuredIndexers.map(idx => ({ ...idx, enabled: true }));
        await fetchWithAuth('/api/admin/settings/prowlarr/indexers', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // flagConfigs left out = the saved flag rules stay as they are
          body: JSON.stringify({
            indexers: indexersForSave,
            ...(indexerPlan.saveFlags ? { flagConfigs } : {}),
            allowEmpty: indexerPlan.allowEmpty,
          }),
        }).then(res => throwUnlessOk(res, 'Failed to save indexer configuration'));
      }

      // Save indexer-wide options (auto-search behavior, etc.)
      await fetchWithAuth('/api/admin/settings/indexer-options', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          skipUnreleased: settings.indexerOptions.skipUnreleased,
          releaseLanguage: settings.indexerOptions.releaseLanguage,
        }),
      }).then(res => {
        if (!res.ok) throw new Error('Failed to save indexer options');
        void mutate(PROVIDERS_KEY); // Refresh the per-request language picker.
      });
      break;

    case 'download':
      await fetchWithAuth('/api/admin/settings/download-client', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings.downloadClient),
      }).then(res => {
        if (!res.ok) throw new Error('Failed to save download client settings');
      });
      break;

    case 'paths':
      await fetchWithAuth('/api/admin/settings/paths', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings.paths),
      }).then(async (res) => {
        if (!res.ok) {
          // The server's reason (e.g. a File placement conflict), else the generic message
          const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
          throw new Error(typeof data?.error === 'string' ? data.error : 'Failed to save paths settings');
        }
      });
      break;

    default:
      throw new Error('Unknown settings tab or tab handles its own saving');
  }
  return result;
};

/** Why the Paths tab can't be saved as it is (a hard link with tags or chapter merge), or null. */
export const pathsPlacementConflict = (settings: Settings): string | null =>
  placementConflict({
    backendMode: settings.backendMode,
    placement: parseFilePlacement(settings.paths.filePlacement),
    tagging: settings.paths.metadataTaggingEnabled,
    merge: settings.paths.chapterMergingEnabled,
  });

/**
 * Validates that authentication is properly configured in Audiobookshelf mode
 */
export const validateAuthSettings = (settings: Settings): { valid: boolean; message?: string } => {
  if (settings.backendMode === 'audiobookshelf') {
    // Case 1: No auth methods enabled and no local users - complete lockout
    if (!settings.oidc.enabled && !settings.registration.enabled && !settings.hasLocalUsers) {
      return {
        valid: false,
        message: 'At least one authentication method must be enabled (OIDC or Manual Registration) since no local users exist. Otherwise, you will be locked out of the system.',
      };
    }

    // Case 2: Only manual registration enabled, but no local admin users
    // This would allow new registrations, but no one can access admin features or approve registrations
    if (!settings.oidc.enabled && settings.registration.enabled && !settings.hasLocalAdmins) {
      return {
        valid: false,
        message: 'Manual registration is enabled but no local admin users exist. New users will be able to register but you will be locked out of admin features. Please enable OIDC or ensure at least one local admin user exists.',
      };
    }
  }
  return { valid: true };
};

/**
 * Gets validation status for the current tab
 */
export const getTabValidation = (
  activeTab: SettingsTab,
  settings: Settings,
  originalSettings: Settings | null,
  validated: {
    plex: boolean;
    audiobookshelf: boolean;
    oidc: boolean;
    registration: boolean;
    prowlarr: boolean;
    download: boolean;
    paths: boolean;
  }
): boolean => {
  switch (activeTab) {
    case 'library':
      return settings.backendMode === 'plex' ? validated.plex : validated.audiobookshelf;
    case 'auth':
      // If OIDC is enabled, it must be validated
      // If OIDC is disabled, we don't require validation for it
      // Registration doesn't require explicit validation (just a toggle)
      if (settings.oidc.enabled) {
        return validated.oidc;
      }
      // If OIDC is disabled, allow saving without validation
      return true;
    case 'prowlarr':
      // Only require validation if URL or API key changed
      // If only indexers/flags changed, allow saving without test
      if (!originalSettings) return validated.prowlarr;

      const prowlarrConnectionChanged =
        settings.prowlarr.url !== originalSettings.prowlarr.url ||
        settings.prowlarr.apiKey !== originalSettings.prowlarr.apiKey;

      return prowlarrConnectionChanged ? validated.prowlarr : true;
    case 'download':
      return validated.download;
    case 'paths':
      return validated.paths && pathsPlacementConflict(settings) === null;
    case 'ebook':
    case 'bookdate':
    case 'discord':
    case 'api':
      return true; // These tabs handle their own saving
    default:
      return false;
  }
};

/**
 * Gets tab configuration based on backend mode
 */
export const getTabs = (backendMode: 'plex' | 'audiobookshelf') => [
  { id: 'library' as const, label: backendMode === 'plex' ? 'Plex' : 'Audiobookshelf', icon: '📺' },
  ...(backendMode === 'audiobookshelf' ? [{ id: 'auth' as const, label: 'Authentication', icon: '🔐' }] : []),
  { id: 'prowlarr' as const, label: 'Indexers', icon: '🔍' },
  { id: 'download' as const, label: 'Download Client', icon: '⬇️' },
  { id: 'paths' as const, label: 'Paths', icon: '📁' },
  { id: 'ebook' as const, label: 'E-book Sidecar', icon: '📖' },
  { id: 'bookdate' as const, label: 'BookDate', icon: '📚' },
  { id: 'notifications' as const, label: 'Notifications', icon: '🔔' },
  { id: 'discord' as const, label: 'Discord', icon: '💬' },
  { id: 'api' as const, label: 'API', icon: '🔑' },
];

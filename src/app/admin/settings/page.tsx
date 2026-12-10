/**
 * Component: Admin Settings Page (Refactored Shell)
 * Documentation: documentation/settings-pages.md
 *
 * This is a refactored shell component that orchestrates the modular tab components.
 * Each tab has been extracted into its own component with dedicated hooks for state management.
 */

'use client';

import { Suspense, useState, useEffect } from 'react';
import { Button } from '@/components/ui/Button';
import Link from 'next/link';
import { fetchWithAuth } from '@/lib/utils/api';

// Tab Components
import { LibraryTab } from './tabs/LibraryTab/LibraryTab';
import { AuthTab } from './tabs/AuthTab/AuthTab';
import { IndexersTab } from './tabs/IndexersTab/IndexersTab';
import { DownloadTab } from './tabs/DownloadTab/DownloadTab';
import { PathsTab } from './tabs/PathsTab/PathsTab';
import { EbookTab } from './tabs/EbookTab/EbookTab';
import { BookDateTab } from './tabs/BookDateTab/BookDateTab';
import { NotificationsTab } from './tabs/NotificationsTab';
import { ApiTab } from './tabs/ApiTab/ApiTab';
import { DiscordTab } from './tabs/DiscordTab/DiscordTab';

// Types and Helpers
import type { Settings, Message } from './lib/types';
import { isIndexerLoadFailureMessage, SAVED_RELOAD_FAILED_TEXT, useConfiguredIndexers } from './lib/useConfiguredIndexers';
import { useSettingsTabUrlState } from './hooks/useSettingsTabUrlState';

import { parseArrayToCommaSeparated, saveTabSettings, validateAuthSettings, getTabValidation, getTabs, pathsPlacementConflict, withSavedServerType, savedSnapshotOf } from './lib/helpers';
import { SERVER_TYPE_CHANGED_TEXT } from './tabs/IndexersTab/useIndexersSettings';

// Saved while the indexer list was not loaded: nothing the admin could edit was lost (editing is locked)
const INDEXERS_NOT_LOADED_MESSAGE =
  'Settings saved. Your saved indexers could not be loaded from Prowlarr, so they were left as they are. ' +
  'Click "Test Connection" on this tab once Prowlarr is reachable to edit them.';
const INDEXERS_STILL_LOADING_MESSAGE = 'Settings saved. The indexer list was still loading, so the saved indexers were left as they are.';

const loadingScreen = (
  <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center">
    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
  </div>
);

function AdminSettingsContent() {
  // Core state
  const [settings, setSettings] = useState<Settings | null>(null);
  const [originalSettings, setOriginalSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // Save confirmations (autoClear) clear themselves after 3 s. One timer, keyed on the message, so a
  // newer message or leaving the page cancels it (tabs only report messages, they keep no timers)
  useEffect(() => {
    if (!message?.autoClear) return;
    const timer = setTimeout(() => setMessage(null), 3000);
    return () => clearTimeout(timer);
  }, [message]);
  // Dynamic tabs (empty while loading); the active one comes from `?tab=`, limited to these
  const tabs = settings ? getTabs(settings.backendMode) : [];
  const { activeTab, selectTab } = useSettingsTabUrlState(tabs.map((tab) => tab.id));

  // Validation state (tracks if each tab's settings are valid)
  const [validated, setValidated] = useState({
    plex: false,
    audiobookshelf: false,
    oidc: false,
    registration: false,
    prowlarr: false,
    download: false,
    paths: false,
  });

  // Indexer-specific state (used by IndexersTab)
  const {
    configuredIndexers,
    setConfiguredIndexers,
    flagConfigs,
    setFlagConfigs,
    indexersLoaded,
    flagsLoaded,
    loadAttempted,
    hasIndexerChanges,
    savePlan,
    fetchIndexers,
    clearIndexers,
    markSaved,
  } = useConfiguredIndexers(setMessage, !!settings?.prowlarr.redetect);

  // Initial data fetch
  useEffect(() => {
    fetchSettings();
  }, []);

  /**
   * Fetches all settings from the API
   */
  const fetchSettings = async () => {
    try {
      const response = await fetchWithAuth('/api/admin/settings');
      if (response.ok) {
        const data = await response.json();

        // Convert OIDC allowed lists from JSON arrays to comma-separated strings for display
        if (data.oidc) {
          data.oidc.allowedEmails = parseArrayToCommaSeparated(data.oidc.allowedEmails);
          data.oidc.allowedUsernames = parseArrayToCommaSeparated(data.oidc.allowedUsernames);
        }

        setSettings(data);
        setOriginalSettings(JSON.parse(JSON.stringify(data)));
      }
    } catch (error) {
      console.error('Failed to fetch settings:', error);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Saves settings for the currently active tab
   */
  const saveSettings = async () => {
    if (!settings) return;

    // Validate auth settings before saving
    if (activeTab === 'auth') {
      const validation = validateAuthSettings(settings);
      if (!validation.valid) {
        setMessage({ type: 'error', text: validation.message! });
        return;
      }
    }

    setSaving(true);
    setMessage(null);

    try {
      const { indexerServer } = await saveTabSettings(activeTab, settings, configuredIndexers, flagConfigs, { indexerPlan: savePlan });
      const connectionChanged =
        settings.prowlarr.url !== originalSettings?.prowlarr.url ||
        settings.prowlarr.apiKey !== originalSettings?.prowlarr.apiKey;
      // Only the fields the save owns change on screen: an edit made while it ran is kept, and so is
      // a re-check that a test which ended meanwhile asked for (the save did not send it)
      const sentRedetect = settings.prowlarr.redetect === true;
      if (indexerServer) setSettings((current) => current && withSavedServerType(current, indexerServer, sentRedetect));
      setOriginalSettings(savedSnapshotOf(indexerServer ? withSavedServerType(settings, indexerServer) : settings));
      if (activeTab === 'prowlarr' && savePlan.saveIndexers) markSaved();
      if (indexerServer && !indexerServer.serverTypeConfirmed) {
        setMessage({ type: 'error', text: indexerServer.message });
        return;
      }
      // The server cleared the saved list (it found another type) while this save sent none: show that
      // A reload that fails says the save worked and the list did not load (one message, not the old list)
      if (indexerServer?.indexersCleared && !savePlan.saveIndexers) {
        setMessage((await fetchIndexers()) ?{ type: 'success', text: `Settings saved. ${SERVER_TYPE_CHANGED_TEXT}` } : { type: 'error', text: SAVED_RELOAD_FAILED_TEXT });
        return;
      }

      if (activeTab === 'prowlarr' && !indexersLoaded) {
        // Connection and options saved; the saved indexers were left as they are.
        // A new connection may reach Prowlarr now: try loading the list from it.
        if (connectionChanged && (await fetchIndexers())) {
          setMessage({ type: 'success', text: 'Settings saved. Indexers loaded from Prowlarr.', autoClear: true });
          return;
        }
        setMessage({ type: 'success', text: loadAttempted ? INDEXERS_NOT_LOADED_MESSAGE : INDEXERS_STILL_LOADING_MESSAGE });
        return;
      }
      setMessage({ type: 'success', text: 'Settings saved successfully!', autoClear: true });
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to save settings',
      });
    } finally {
      setSaving(false);
    }
  };

  // Loading state
  if (loading || !settings) {
    return loadingScreen;
  }

  // Validation and change detection
  const currentTabValidation = getTabValidation(activeTab, settings, originalSettings, validated);

  // Check for unsaved changes in settings and indexer-specific state
  const hasUnsavedChanges = (() => {
    // For prowlarr tab, also check indexers and flag configs
    if (activeTab === 'prowlarr') {
      return JSON.stringify(settings) !== JSON.stringify(originalSettings) || hasIndexerChanges;
    }
    // A pending server re-check (`redetect`, never stored) is an Indexers change only
    return JSON.stringify(savedSnapshotOf(settings)) !== JSON.stringify(originalSettings && savedSnapshotOf(originalSettings));
  })();

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Header */}
        <div className="sticky top-0 z-10 mb-8 flex items-center justify-between bg-gray-50 dark:bg-gray-900 py-4 -mx-4 px-4 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8 border-b border-gray-200 dark:border-gray-800">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 dark:text-gray-100">
              Settings
            </h1>
            <p className="text-gray-600 dark:text-gray-400 mt-2">
              Configure system integrations and preferences
            </p>
          </div>
          <Link
            href="/admin"
            className="inline-flex items-center gap-2 px-4 py-2 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100 rounded-lg transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
            <span>Back to Dashboard</span>
          </Link>
        </div>

        {/* Tab Navigation */}
        <div className="mb-6 border-b border-gray-200 dark:border-gray-700">
          <nav className="flex space-x-8 overflow-x-auto" aria-label="Tabs">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => selectTab(tab.id)}
                className={`
                  whitespace-nowrap py-4 px-1 border-b-2 font-medium text-sm flex items-center gap-2
                  ${
                    activeTab === tab.id
                      ? 'border-blue-500 text-blue-600 dark:text-blue-400'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
                  }
                `}
              >
                <span>{tab.icon}</span>
                {tab.label}
              </button>
            ))}
          </nav>
        </div>

        {/* Message Display */}
        {message && (
          <div
            className={`mb-6 p-4 rounded-lg ${
              message.type === 'success'
                ? 'bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-200'
                : 'bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200'
            }`}
          >
            {message.text}
          </div>
        )}

        {/* Tab Content */}
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
          {/* Library Tab */}
          {activeTab === 'library' && (
            <LibraryTab
              settings={settings}
              onChange={setSettings}
              onValidationChange={(section, isValid) => {
                setValidated({ ...validated, [section]: isValid });
              }}
              onSuccess={(msg) => setMessage({ type: 'success', text: msg })}
              onError={(msg) => setMessage({ type: 'error', text: msg })}
            />
          )}

          {/* Auth Tab (only in Audiobookshelf mode) */}
          {activeTab === 'auth' && settings?.backendMode === 'audiobookshelf' && (
            <AuthTab
              settings={settings}
              onChange={setSettings}
              onValidationChange={(section, isValid) => {
                setValidated({ ...validated, [section]: isValid });
              }}
              onSuccess={(msg) => setMessage({ type: 'success', text: msg })}
              onError={(msg) => setMessage({ type: 'error', text: msg })}
            />
          )}

          {/* Indexers Tab */}
          {activeTab === 'prowlarr' && (
            <IndexersTab
              settings={settings}
              originalSettings={originalSettings}
              indexers={configuredIndexers}
              flagConfigs={flagConfigs}
              onChange={(next) => setSettings((current) => (typeof next === 'function' ? current && next(current) : next))}
              onIndexersChange={setConfiguredIndexers}
              onClearIndexers={clearIndexers}
              indexersLoaded={indexersLoaded}
              flagsLoaded={flagsLoaded}
              onFlagConfigsChange={setFlagConfigs}
              onValidationChange={(isValid) => {
                setValidated((current) => ({ ...current, prowlarr: isValid }));
                // A successful connection test supersedes an earlier "failed to load" banner
                if (isValid) setMessage((current) => (isIndexerLoadFailureMessage(current) ? null : current));
              }}
              onRefreshIndexers={async () => { await fetchIndexers(true); }}
              saving={saving}
            />
          )}

          {/* Download Client Tab */}
          {activeTab === 'download' && (
            <DownloadTab
              downloadClient={settings.downloadClient}
              onChange={(dc) => setSettings({ ...settings, downloadClient: dc })}
              onValidationChange={(isValid) => setValidated({ ...validated, download: isValid })}
            />
          )}

          {/* Paths Tab */}
          {activeTab === 'paths' && (
            <PathsTab
              paths={settings.paths}
              backendMode={settings.backendMode}
              onChange={(paths) => setSettings({ ...settings, paths })}
              onValidationChange={(isValid) => setValidated({ ...validated, paths: isValid })}
            />
          )}

          {/* E-book Sidecar Tab */}
          {activeTab === 'ebook' && (
            <EbookTab
              ebook={settings.ebook}
              onChange={(ebook) => setSettings({ ...settings, ebook })}
              // The e-book tab only reports its save confirmation
              onSuccess={(msg) => setMessage({ type: 'success', text: msg, autoClear: true })}
              onError={(msg) => setMessage({ type: 'error', text: msg })}
              markAsSaved={() => setOriginalSettings(savedSnapshotOf(settings))}
            />
          )}

          {/* BookDate Tab */}
          {activeTab === 'bookdate' && (
            <BookDateTab
              onSuccess={(msg) => setMessage({ type: 'success', text: msg })}
              onError={(msg) => setMessage({ type: 'error', text: msg })}
            />
          )}

          {/* Notifications Tab */}
          {activeTab === 'notifications' && <NotificationsTab />}

          {/* Discord Tab (saves itself) */}
          {activeTab === 'discord' && (
            <DiscordTab
              onSuccess={(msg) => setMessage({ type: 'success', text: msg, autoClear: true })}
              onError={(msg) => setMessage({ type: 'error', text: msg })}
            />
          )}

          {/* API Tab */}
          {activeTab === 'api' && <ApiTab />}

          {/* Save Button (only for tabs that save through main page) */}
          {activeTab !== 'ebook' && activeTab !== 'bookdate' && activeTab !== 'notifications' && activeTab !== 'discord' && activeTab !== 'api' && (
            <div className="mt-8 flex gap-4">
              <Button
                onClick={saveSettings}
                disabled={saving || !currentTabValidation || !hasUnsavedChanges}
                variant="primary"
              >
                {saving ? 'Saving...' : 'Save Settings'}
              </Button>
              {!currentTabValidation && hasUnsavedChanges && (
                <p className="text-sm text-gray-500 dark:text-gray-400 self-center">
                  {activeTab === 'prowlarr'
                    ? 'Please test the Prowlarr connection before saving'
                    : activeTab === 'paths' && pathsPlacementConflict(settings)
                      ? pathsPlacementConflict(settings)
                      : 'Please test the connection before saving'}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// useSearchParams (the tab in `?tab=`) needs a Suspense boundary for the static build
export default function AdminSettings() {
  return (
    <Suspense fallback={loadingScreen}>
      <AdminSettingsContent />
    </Suspense>
  );
}

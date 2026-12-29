/**
 * Component: Audiobook Details Modal
 * Documentation: documentation/frontend/components.md
 *
 * Premium modal design with mobile-first sticky actions
 * Matches the Apple-inspired card aesthetic
 */

'use client';

import { createPortal } from 'react-dom';
import { InteractiveTorrentSearchModal } from '@/components/requests/InteractiveTorrentSearchModal';
import { ReportIssueModal } from '@/components/audiobooks/ReportIssueModal';
import { ManualImportBrowser } from '@/components/audiobooks/ManualImportBrowser';
import { FolderArrowDownIcon, EyeSlashIcon } from '@heroicons/react/24/outline';
import { EyeSlashIcon as EyeSlashSolidIcon } from '@heroicons/react/24/solid';
import { ExplicitCheckbox } from '@/components/requests/ExplicitCheckbox';
import { LibraryAccessButton } from './LibraryAccessButton';
import { AudiobookDetailsContent } from './AudiobookDetailsContent';
import { useAudiobookDetailsState, type AudiobookDetailsModalProps } from './useAudiobookDetailsState';
import { releaseLanguages, type ReleaseLanguage } from '@/lib/utils/release-language-settings';

export function AudiobookDetailsModal(props: AudiobookDetailsModalProps) {
  const state = useAudiobookDetailsState(props);
  const {
    isOpen, mounted, onClose, audiobook, isLoading, hideRequestActions, showExplicit, explicit, setExplicit,
    user, requestExplicit, status, libraryAccess, onLibraryAccessChange, showNotification, onRequestSuccess,
    handleRequest, isRequesting, isAvailable, accessRequest, handleInteractiveSearch, effectiveStatus,
    setShowManualImport, canShowEbookButtons, handleFetchEbook, isFetchingEbook, setShowInteractiveSearchEbook,
    isLoadingIgnore, handleToggleIgnore, isTogglingIgnore, isIgnored, adminActions, showToast, toastType,
    toastMessage, showInteractiveSearch, setShowInteractiveSearch, advanceRequestId, sendExplicit,
    markBeforeAdvance, showInteractiveSearchEbook, revalidateEbookStatus, isEbookRequest, asin,
    showReportIssue, setShowReportIssue, plexGuid, showManualImport, setLocalRequestStatus, onStatusChange,
    requestType, requestId, showLanguage, preferredLanguage, setPreferredLanguage,
  } = state;
  if (!isOpen || !mounted) return null;

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
      style={{ height: '100dvh' }}
      onClick={onClose}
    >
      {/* Modal Container - uses dvh for PWA support */}
      <div
        className="relative w-full sm:max-w-2xl lg:max-w-3xl bg-white dark:bg-gray-900 sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-in slide-in-from-bottom-4 sm:slide-in-from-bottom-0 sm:zoom-in-95 duration-300"
        style={{
          maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px))',
          paddingTop: 'env(safe-area-inset-top, 0px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile: Sticky Header with Close */}
        <div className="sticky top-0 z-20 flex items-center justify-between px-4 py-3 bg-white/80 dark:bg-gray-900/80 backdrop-blur-md border-b border-gray-200/50 dark:border-gray-700/50 sm:hidden">
          <span className="text-sm font-medium text-gray-500 dark:text-gray-400">Audiobook Details</span>
          <button
            onClick={onClose}
            className="p-2 -mr-2 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            aria-label="Close"
          >
            <svg className="w-5 h-5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Desktop: Close Button */}
        <button
          onClick={onClose}
          className="hidden sm:flex absolute top-4 right-4 z-20 p-2 rounded-full bg-gray-100/80 dark:bg-gray-800/80 backdrop-blur-sm hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
          aria-label="Close"
        >
          <svg className="w-5 h-5 text-gray-600 dark:text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>

        <AudiobookDetailsContent state={state} />


        {/* Sticky Action Bar - hidden when opened from read-only contexts */}
        {audiobook && !isLoading && !hideRequestActions && (
          <div
            className="sticky bottom-0 z-20 p-4 bg-white/80 dark:bg-gray-900/80 backdrop-blur-md border-t border-gray-200/50 dark:border-gray-700/50"
            style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))' }}
          >
            {showLanguage && (
              <label className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-gray-800 dark:text-gray-200">
                Preferred language
                <select
                  className="min-h-10 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                  disabled={isRequesting}
                  value={preferredLanguage ?? ''}
                  onChange={event => setPreferredLanguage((event.target.value || undefined) as ReleaseLanguage | undefined)}
                >
                  <option value="">Use system default</option>
                  {Object.entries(releaseLanguages).map(([code, label]) => (
                    <option key={code} value={code}>{label}</option>
                  ))}
                </select>
              </label>
            )}
            {showExplicit && (
              <ExplicitCheckbox checked={explicit} onChange={setExplicit} isAdmin={user?.role === 'admin'} locked={requestExplicit} className="-mt-2 mb-1" />
            )}
            <div className="flex items-center gap-3">
              {/* Main Action */}
              <div className="flex-1">
                {status.type === 'available' ? (
                  <LibraryAccessButton audiobook={audiobook} access={libraryAccess} onAccessChange={onLibraryAccessChange} onNotify={showNotification} onRequested={() => { setTimeout(onClose, 1500); onRequestSuccess?.(); }} />
                ) : status.canRequest ? (
                  <button
                    onClick={handleRequest}
                    disabled={isRequesting || !user}
                    className="w-full py-3 px-4 rounded-xl font-semibold text-white bg-blue-600 hover:bg-blue-700 active:scale-[0.98] transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isRequesting ? (
                      <span className="flex items-center justify-center gap-2">
                        <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                        Requesting...
                      </span>
                    ) : !user ? 'Sign in to Request' : 'Request Audiobook'}
                  </button>
                ) : (
                  <button
                    disabled
                    className={`
                      w-full py-3 px-4 rounded-xl font-semibold
                      ${status.type === 'downloaded' ? 'text-green-700 dark:text-green-400 bg-green-100 dark:bg-green-900/30' : ''}
                      ${status.type === 'processing' ? 'text-amber-700 dark:text-amber-400 bg-amber-100 dark:bg-amber-900/30' : ''}
                      ${status.type === 'pending' ? 'text-blue-700 dark:text-blue-400 bg-blue-100 dark:bg-blue-900/30' : ''}
                      ${status.type === 'denied' ? 'text-red-700 dark:text-red-400 bg-red-100 dark:bg-red-900/30' : ''}
                    `}
                  >
                    {status.type === 'processing' && (
                      <span className="flex items-center justify-center gap-2">
                        <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                        Processing
                      </span>
                    )}
                    {status.type === 'downloaded' && status.label}
                    {status.type === 'pending' && status.label}
                    {status.type === 'denied' && 'Request Denied'}
                  </button>
                )}
              </div>

              {/* Interactive Search - only if not available (or a My Requests card's downloaded request) and user has permission */}
              {!isAvailable && status.type !== 'available' && !accessRequest && (user?.role === 'admin' || user?.permissions?.interactiveSearch !== false) && (
                <button
                  onClick={handleInteractiveSearch}
                  disabled={!user}
                  className="p-3 rounded-xl bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 hover:bg-purple-200 dark:hover:bg-purple-900/50 transition-colors disabled:opacity-50"
                  title="Interactive Search"
                >
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                </button>
              )}

              {/* Manual Import - admin only, hidden during active processing and completed states, never on an access request */}
              {user?.role === 'admin' && !isAvailable && !accessRequest && !['downloading', 'processing', 'searching', 'downloaded', 'completed', 'available'].includes(effectiveStatus || '') && (
                <button
                  onClick={() => setShowManualImport(true)}
                  className="p-3 rounded-xl bg-teal-100 dark:bg-teal-900/30 text-teal-600 dark:text-teal-400 hover:bg-teal-200 dark:hover:bg-teal-900/50 transition-colors"
                  title="Manual Import"
                >
                  <FolderArrowDownIcon className="w-6 h-6" />
                </button>
              )}

              {/* Ebook Buttons - only when available and enabled */}
              {canShowEbookButtons && user && (
                <>
                  <button
                    onClick={handleFetchEbook}
                    disabled={isFetchingEbook}
                    className="p-3 rounded-xl bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400 hover:bg-orange-200 dark:hover:bg-orange-900/50 transition-colors disabled:opacity-50"
                    title="Grab Ebook"
                  >
                    {isFetchingEbook ? (
                      <svg className="w-6 h-6 animate-spin" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                    ) : (
                      <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
                      </svg>
                    )}
                  </button>
                  {(user?.role === 'admin' || user?.permissions?.interactiveSearch !== false) && (
                    <button
                      onClick={() => setShowInteractiveSearchEbook(true)}
                      className="p-3 rounded-xl bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400 hover:bg-orange-200 dark:hover:bg-orange-900/50 transition-colors"
                      title="Search Ebook Sources"
                    >
                      <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                      </svg>
                    </button>
                  )}
                </>
              )}

              {/* Ignore Toggle - always visible when user is logged in */}
              {user && !isLoadingIgnore && (
                <button
                  onClick={handleToggleIgnore}
                  disabled={isTogglingIgnore}
                  className={`p-3 rounded-xl transition-colors disabled:opacity-50 ${
                    isIgnored
                      ? 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300'
                      : 'bg-gray-100 dark:bg-gray-800/50 text-gray-400 dark:text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-700'
                  }`}
                  title={isIgnored ? 'Stop Ignoring — auto-requests will resume for this book' : 'Ignore from Auto-Requests'}
                >
                  {isIgnored ? (
                    <EyeSlashSolidIcon className="w-6 h-6" />
                  ) : (
                    <EyeSlashIcon className="w-6 h-6" />
                  )}
                </button>
              )}

            </div>

            {/* Admin Actions Row (Approve / Search / Deny) — injected by admin pages */}
            {adminActions && (
              <div className="flex items-center gap-2 mt-3 pt-3 border-t border-amber-200 dark:border-amber-700/50">
                {adminActions}
              </div>
            )}
          </div>
        )}

        {/* Toast Notification */}
        {showToast && (
          <div className={`
            absolute bottom-20 left-1/2 -translate-x-1/2 z-30
            px-4 py-2.5 rounded-xl shadow-lg backdrop-blur-md
            ${toastType === 'success' ? 'bg-emerald-500/95 text-white' : 'bg-red-500/95 text-white'}
            animate-in fade-in slide-in-from-bottom-2 duration-200
          `}>
            <p className="text-sm font-medium whitespace-nowrap">{toastMessage}</p>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {createPortal(modalContent, document.body)}

      {/* Interactive Search Modal (Audiobook) */}
      {showInteractiveSearch && audiobook && (
        <InteractiveTorrentSearchModal
          isOpen={showInteractiveSearch}
          onClose={() => {
            setShowInteractiveSearch(false);
            onClose();
          }}
          onSuccess={() => {
            onRequestSuccess?.();
          }}
          requestId={advanceRequestId}
          audiobook={{
            title: audiobook.title,
            author: audiobook.author,
          }}
          fullAudiobook={audiobook}
          preferredLanguage={advanceRequestId ? undefined : preferredLanguage}
          explicit={sendExplicit}
          beforeSelect={markBeforeAdvance}
        />
      )}

      {/* Interactive Search Modal (Ebook) */}
      {showInteractiveSearchEbook && audiobook && (
        <InteractiveTorrentSearchModal
          isOpen={showInteractiveSearchEbook}
          onClose={() => {
            setShowInteractiveSearchEbook(false);
            revalidateEbookStatus();
          }}
          onSuccess={(outcome) => {
            revalidateEbookStatus();
            showNotification(outcome?.needsApproval ? 'Ebook request submitted for approval!' : 'Ebook download started!');
          }}
          requestId={isEbookRequest ? advanceRequestId : undefined}
          asin={asin}
          audiobook={{
            title: audiobook.title,
            author: audiobook.author,
          }}
          searchMode="ebook"
        />
      )}

      {/* Report Issue Modal */}
      {showReportIssue && audiobook && (
        <ReportIssueModal
          isOpen={showReportIssue}
          onClose={() => setShowReportIssue(false)}
          onSuccess={() => {
            setShowReportIssue(false);
            showNotification('Issue reported!');
          }}
          asin={asin}
          bookTitle={audiobook.title}
          bookAuthor={audiobook.author}
          coverArtUrl={audiobook.coverArtUrl}
          plexGuid={plexGuid}
        />
      )}

      {/* Manual Import Browser */}
      {showManualImport && audiobook && (
        <ManualImportBrowser
          isOpen={showManualImport}
          onClose={() => setShowManualImport(false)}
          onSuccess={() => {
            setLocalRequestStatus('processing');
            onStatusChange?.('processing');
            showNotification('Import started — files are being processed');
            onRequestSuccess?.();
          }}
          audiobook={{
            asin: audiobook.asin,
            title: audiobook.title,
            author: audiobook.author,
            coverArtUrl: audiobook.coverArtUrl,
          }}
          requestType={requestType}
          requestId={isEbookRequest ? requestId ?? undefined : undefined}
        />
      )}
    </>
  );
}

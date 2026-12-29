/**
 * Component: Audiobook details and request state
 * Documentation: documentation/frontend/components.md
 */

'use client';

import React, { useEffect, useState } from 'react';
import { useAudiobookDetails } from '@/lib/hooks/useAudiobooks';
import { useCreateRequest, useEbookStatus, useDownloadStatus, useFetchEbookByAsin } from '@/lib/hooks/useRequests';
import { useAuth } from '@/contexts/AuthContext';
import { usePreferences } from '@/contexts/PreferencesContext';
import { fetchWithAuth } from '@/lib/utils/api';
import { useIsIgnored, useToggleIgnore } from '@/lib/hooks/useIgnoredAudiobooks';
import { ADVANCEABLE_FROM_INTERACTIVE_SEARCH, EBOOK_ADVANCEABLE_FROM_INTERACTIVE_SEARCH, bookDisplayState } from '@/lib/constants/request-statuses';
import { statusLabel } from '@/components/requests/StatusBadge';
import { useExplicitMarkEnabled, useSetExplicit } from '@/lib/hooks/useExplicitMark';
import { useLibraryEdition } from '@/lib/hooks/useLibraryEdition';
import { type AccessOutcome, type LibraryAccess } from '@/components/audiobooks/LibraryAccessButton';
import useSWR from 'swr';
import type { ReleaseLanguage } from '@/lib/utils/release-language-settings';

export interface AudiobookDetailsModalProps {
  asin: string;
  /** Effective library ASIN of a delivered request (#325): when it differs, the details show that edition; every action keeps `asin` */
  libraryAsin?: string | null;
  isOpen: boolean;
  onClose: () => void;
  onRequestSuccess?: () => void;
  onStatusChange?: (newStatus: string) => void;
  onIgnoreChange?: (isIgnored: boolean) => void;
  isRequested?: boolean;
  requestStatus?: string | null;
  isAvailable?: boolean;
  requestedByUsername?: string | null;
  /** In-flight request id for this audiobook (own or other user's). When set together with an advanceable status and own/admin viewer, Interactive Search → Download routes through select-torrent instead of creating a new request. */
  requestId?: string | null;
  /** Owner of the in-flight request (matcher-populated). Used together with the viewer's id/role to gate advance-vs-create routing. */
  requestedByUserId?: string | null;
  /** Type of the request behind requestId. 'ebook' (My Requests ebook card) makes Interactive Search search ebooks for it. */
  requestType?: 'audiobook' | 'ebook';
  /** The request behind requestId is marked Explicit (#542): a re-request keeps it, so the box starts checked */
  requestExplicit?: boolean;
  hideRequestActions?: boolean;
  hasReportedIssue?: boolean;
  /** Library item the card links to; Report Issue sends it (a card owned through another edition, #639) */
  plexGuid?: string | null;
  aiReason?: string | null;
  /** Optional admin action buttons (Approve / Search / Deny) rendered as a second row in the action bar */
  adminActions?: React.ReactNode;
  /** Search cards, book in the library, requester tags on: the caller's access state (LibraryAccessButton) */
  libraryAccess?: LibraryAccess | null;
  onLibraryAccessChange?: (outcome: AccessOutcome) => void;
  /** The request behind requestId is an access request: no Interactive Search, no Manual Import (both answer 409) */
  accessRequest?: boolean;
}

// Status helper
const getStatusInfo = (isAvailable: boolean, requestStatus: string | null, requestedByUsername: string | null) => {
  const state = bookDisplayState(isAvailable, requestStatus);
  if (state === 'available') {
    return { type: 'available', label: 'In Your Library', canRequest: false };
  }

  if (state === 'downloaded') {
    return { type: 'downloaded', label: statusLabel('downloaded'), canRequest: false };
  }

  if (state === 'processing') {
    return { type: 'processing', label: 'Processing', canRequest: false };
  }

  if (state === 'pending') {
    const label = requestStatus === 'awaiting_approval'
      ? requestedByUsername ? `Pending Approval (${requestedByUsername})` : 'Pending Approval'
      : requestedByUsername ? `Requested by ${requestedByUsername}` : 'Requested';
    return { type: 'pending', label, canRequest: false };
  }

  if (state === 'denied') {
    return { type: 'denied', label: 'Request Denied', canRequest: true };
  }

  return { type: 'none', label: '', canRequest: true };
};

export function useAudiobookDetailsState({
  asin,
  libraryAsin = null,
  isOpen,
  onClose,
  onRequestSuccess,
  onStatusChange,
  onIgnoreChange,
  isRequested = false,
  requestStatus = null,
  isAvailable = false,
  requestedByUsername = null,
  requestId = null,
  requestedByUserId = null,
  requestType = 'audiobook',
  requestExplicit = false,
  hideRequestActions = false,
  hasReportedIssue = false,
  plexGuid = null,
  aiReason = null,
  adminActions,
  libraryAccess = null,
  onLibraryAccessChange,
  accessRequest = false,
}: AudiobookDetailsModalProps) {
  const { user } = useAuth();
  const { squareCovers } = usePreferences();
  const { audiobook, audibleBaseUrl, isLoading: isLoadingRequested, error } = useAudiobookDetails(isOpen ? asin : null);
  // Display only (#325): the library's edition when it differs; actions below keep `asin` and `audiobook`
  const library = useLibraryEdition(asin, libraryAsin, isOpen);
  const shown = library.libraryBook ?? audiobook;
  const shownAsin = library.libraryBook ? library.libraryAsin ?? asin : asin;
  const isLoading = isLoadingRequested || library.isLoading;
  const { createRequest, isLoading: isRequesting } = useCreateRequest();
  const { ebookStatus, revalidate: revalidateEbookStatus } = useEbookStatus(isOpen && isAvailable ? asin : null);
  const { downloadAvailable, requestId: downloadRequestId } = useDownloadStatus(isOpen ? asin : null);
  const { fetchEbook, isLoading: isFetchingEbook } = useFetchEbookByAsin();

  const { isIgnored, ignoredId, isLoading: isLoadingIgnore } = useIsIgnored(isOpen ? asin : null);
  const { addIgnore, removeIgnore } = useToggleIgnore();

  const [showToast, setShowToast] = useState(false);
  const [toastMessage, setToastMessage] = useState('');
  const [toastType, setToastType] = useState<'success' | 'error'>('success');
  const [mounted, setMounted] = useState(false);
  const [showInteractiveSearch, setShowInteractiveSearch] = useState(false);
  const [showInteractiveSearchEbook, setShowInteractiveSearchEbook] = useState(false);
  const [showReportIssue, setShowReportIssue] = useState(false);
  const [showManualImport, setShowManualImport] = useState(false);
  const [asinCopied, setAsinCopied] = useState(false);
  const [localRequestStatus, setLocalRequestStatus] = useState<string | null>(requestStatus ?? null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [coverError, setCoverError] = useState(false);
  const [isTogglingIgnore, setIsTogglingIgnore] = useState(false);
  // The Explicit box starts from the request's mark each time the modal opens or the mark changes
  const [explicit, setExplicit] = useState(requestExplicit);
  const [explicitFrom, setExplicitFrom] = useState({ requestExplicit, isOpen });
  if (explicitFrom.requestExplicit !== requestExplicit || explicitFrom.isOpen !== isOpen) {
    setExplicitFrom({ requestExplicit, isOpen });
    setExplicit(requestExplicit);
  }
  const explicitMarkOn = useExplicitMarkEnabled();
  const { setExplicit: saveExplicitMark } = useSetExplicit();

  // Sync local status when the prop changes (e.g. page data refreshes)
  useEffect(() => {
    setLocalRequestStatus(requestStatus ?? null);
  }, [requestStatus]);

  const effectiveStatus = localRequestStatus;
  const status = getStatusInfo(isAvailable, effectiveStatus, requestedByUsername);
  const summaryText = shown?.description?.trim() ?? '';
  const canShowEbookButtons = isAvailable && !libraryAccess && ebookStatus?.ebookSourcesEnabled && !ebookStatus?.hasActiveEbookRequest;
  // Explicit mark (#542): wherever Request shows, Audiobookshelf with the setting on, never on a denied request
  const showExplicit = explicitMarkOn && !!user && status.canRequest && effectiveStatus !== 'denied' && requestType !== 'ebook';
  const sendExplicit = showExplicit && explicit;

  const canChooseLanguage = isOpen && !!user && status.canRequest && !accessRequest && requestType !== 'ebook';
  const { data: features } = useSWR<{ releaseLanguageEnabled?: boolean }>(
    canChooseLanguage ? '/api/auth/providers' : null,
    async (url: string) => (await fetch(url)).json(),
    { revalidateOnFocus: false },
  );
  const showLanguage = canChooseLanguage && features?.releaseLanguageEnabled === true;
  const [choice, setPreferredLanguage] = useState<ReleaseLanguage>();
  const [choiceFor, setChoiceFor] = useState({ asin, isOpen });
  if (choiceFor.asin !== asin || choiceFor.isOpen !== isOpen) {
    setChoiceFor({ asin, isOpen });
    setPreferredLanguage(undefined);
  }
  const preferredLanguage = showLanguage ? choice : undefined;

  // Advance the existing request via select-torrent (instead of creating a new one)
  // only when the viewer owns the request, or is admin, AND the status is one we route on.
  // Outside this predicate the search modal falls back to today's "create new request" path.
  const isEbookRequest = requestType === 'ebook';
  const advanceableStatuses: readonly string[] = isEbookRequest
    ? EBOOK_ADVANCEABLE_FROM_INTERACTIVE_SEARCH
    : ADVANCEABLE_FROM_INTERACTIVE_SEARCH;
  const shouldAdvance = !!requestId
    && !!user
    && (requestedByUserId === user.id || user.role === 'admin')
    && advanceableStatuses.includes(effectiveStatus ?? '');
  const advanceRequestId = shouldAdvance ? requestId ?? undefined : undefined;
  // Advancing sends no mark (select-torrent): a new tick is saved on the request when the pick is
  // confirmed, before the download starts; a failed save starts nothing (#542)
  const markBeforeAdvance = advanceRequestId && sendExplicit && !requestExplicit
    ? () => saveExplicitMark(advanceRequestId, true).then(() => undefined, () => {
        throw new Error("The Explicit mark wasn't saved, so the download didn't start. Try again.");
      })
    : undefined;

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = 'unset';
    }
    return () => {
      document.body.style.overflow = 'unset';
    };
  }, [isOpen]);

  const showNotification = (message: string, type: 'success' | 'error' = 'success') => {
    setToastMessage(message);
    setToastType(type);
    setShowToast(true);
    setTimeout(() => setShowToast(false), 3000);
  };

  const handleRequest = async () => {
    if (!user || !audiobook) {
      showNotification('Please log in to request audiobooks', 'error');
      return;
    }

    try {
      await createRequest(audiobook, { explicit: sendExplicit, ...(preferredLanguage && { preferredLanguage }) });
      setLocalRequestStatus('pending');
      onStatusChange?.('pending');
      showNotification('Request created!');
      setTimeout(onClose, 1500);
      onRequestSuccess?.();
    } catch (err) {
      showNotification(err instanceof Error ? err.message : 'Failed to create request', 'error');
    }
  };

  const handleInteractiveSearch = () => {
    if (!user || !audiobook) {
      showNotification('Please log in to request audiobooks', 'error');
      return;
    }
    // An ebook request searches ebook sources (for that request when advanceable, else by ASIN)
    if (isEbookRequest) {
      setShowInteractiveSearchEbook(true);
    } else {
      setShowInteractiveSearch(true);
    }
  };

  const handleFetchEbook = async () => {
    if (!user) {
      showNotification('Please log in to request ebooks', 'error');
      return;
    }

    try {
      const result = await fetchEbook(asin);
      revalidateEbookStatus();
      showNotification(result.needsApproval ? 'Ebook request submitted for approval!' : 'Ebook search started!');
    } catch (err) {
      showNotification(err instanceof Error ? err.message : 'Failed to request ebook', 'error');
    }
  };

  const handleCopyAsin = async () => {
    try {
      await navigator.clipboard.writeText(shownAsin);
      setAsinCopied(true);
      setTimeout(() => setAsinCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy ASIN:', err);
    }
  };

  const handleDownload = async () => {
    if (!downloadRequestId) return;
    setIsDownloading(true);
    try {
      const res = await fetchWithAuth(`/api/requests/${downloadRequestId}/download-token`, { method: 'POST' });
      if (!res.ok) throw new Error('Failed to get download link');
      const { downloadUrl } = await res.json();
      window.location.href = downloadUrl;
    } catch (err) {
      console.error('Failed to initiate download:', err);
      showNotification('Failed to start download. Please try again.', 'error');
    } finally {
      setIsDownloading(false);
    }
  };

  const handleToggleIgnore = async () => {
    if (!user || !audiobook) return;
    setIsTogglingIgnore(true);
    try {
      if (isIgnored && ignoredId) {
        await removeIgnore(ignoredId, asin);
        onIgnoreChange?.(false);
        showNotification('Removed from ignore list');
      } else {
        await addIgnore({
          asin,
          title: audiobook.title,
          author: audiobook.author,
          coverArtUrl: audiobook.coverArtUrl,
        });
        onIgnoreChange?.(true);
        showNotification('Added to ignore list — auto-requests will skip this book');
      }
    } catch (err) {
      showNotification(err instanceof Error ? err.message : 'Failed to update ignore status', 'error');
    } finally {
      setIsTogglingIgnore(false);
    }
  };

  return {
    isOpen, mounted, onClose, audiobook, isLoading, hideRequestActions, showExplicit, explicit, setExplicit,
    user, requestExplicit, status, libraryAccess, onLibraryAccessChange, showNotification, onRequestSuccess,
    handleRequest, isRequesting, isAvailable, accessRequest, handleInteractiveSearch, effectiveStatus,
    setShowManualImport, canShowEbookButtons, handleFetchEbook, isFetchingEbook, setShowInteractiveSearchEbook,
    isLoadingIgnore, handleToggleIgnore, isTogglingIgnore, isIgnored, adminActions, showToast, toastType,
    toastMessage, showInteractiveSearch, setShowInteractiveSearch, advanceRequestId, sendExplicit,
    markBeforeAdvance, showInteractiveSearchEbook, revalidateEbookStatus, isEbookRequest, asin,
    showReportIssue, setShowReportIssue, plexGuid, showManualImport, setLocalRequestStatus, onStatusChange,
    requestType, requestId, showLanguage, preferredLanguage, setPreferredLanguage,
    hasReportedIssue, error, shown, squareCovers, coverError, setCoverError, library, summaryText,
    aiReason, handleCopyAsin, shownAsin, asinCopied, audibleBaseUrl, downloadAvailable, downloadRequestId, handleDownload, isDownloading, ebookStatus,
  };
}

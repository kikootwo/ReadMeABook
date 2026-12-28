/**
 * Component: Interactive torrent search state and download selection
 * Documentation: documentation/phase3/prowlarr.md
 */

import React, { useState, useEffect, useEffectEvent, useRef, useCallback } from 'react';
import type { ReleaseLanguage } from '@/lib/utils/release-language-settings';
import { TorrentResult, RankedTorrent } from '@/lib/utils/ranking-algorithm';
import {
  useInteractiveSearch,
  useSelectTorrent,
  useSearchTorrents,
  useRequestWithTorrent,
  useInteractiveSearchEbook,
  useSelectEbook,
  useInteractiveSearchEbookByAsin,
  useSelectEbookByAsin,
} from '@/lib/hooks/useRequests';
import { useReplaceWithTorrent } from '@/lib/hooks/useReportedIssues';
import { Audiobook } from '@/lib/hooks/useAudiobooks';
import { fetchWithAuth } from '@/lib/utils/api';
import { normalizeReleaseKey } from '@/lib/utils/release-key';

interface BlockedReleaseLookup {
  /** normalized release key → reason text */
  byKey: Map<string, string>;
  /** release hash (torrentHash / nzbId / infoHash) → reason text */
  byHash: Map<string, string>;
}

const EMPTY_BLOCKED_LOOKUP: BlockedReleaseLookup = {
  byKey: new Map(),
  byHash: new Map(),
};

export interface InteractiveTorrentSearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  requestId?: string; // Optional - only provided when called from existing request
  asin?: string; // Optional - ASIN for ebook mode when no request exists
  audiobook: {
    title: string;
    author: string;
  };
  customSearchTerms?: string | null; // Optional - admin-set custom search terms override
  fullAudiobook?: Audiobook; // Optional - only provided when called from details modal
  onSuccess?: (outcome?: { needsApproval?: boolean }) => void; // needsApproval: an ebook pick waits for an admin
  searchMode?: 'audiobook' | 'ebook'; // Search mode - defaults to audiobook
  replaceIssueId?: string; // Optional - when set, confirm handler calls replace endpoint instead
  onConfirm?: (torrent: TorrentResult) => Promise<void>; // Optional - overrides default confirm handler
  preferredLanguage?: ReleaseLanguage;
  explicit?: boolean; // Optional - new request from the details modal is marked Explicit (#542)
  beforeSelect?: () => Promise<void>; // Optional - runs before select-torrent on an existing request; a throw stops the pick and shows its message (#542)
}

export function useInteractiveTorrentSearch({
  isOpen,
  onClose,
  requestId,
  asin,
  audiobook,
  customSearchTerms,
  fullAudiobook,
  onSuccess,
  searchMode = 'audiobook',
  replaceIssueId,
  onConfirm,
  preferredLanguage,
  explicit,
  beforeSelect,
}: InteractiveTorrentSearchModalProps) {
  // Hooks for existing audiobook request flow
  const { searchTorrents: searchByRequestId, isLoading: isSearchingByRequest, error: searchByRequestError, searchFailures: byRequestFailures } = useInteractiveSearch();
  const { selectTorrent, isLoading: isSelectingTorrent, error: selectTorrentError } = useSelectTorrent();

  // Hook for reported issue replacement flow
  const { replaceWithTorrent, isLoading: isReplacing, error: replaceError } = useReplaceWithTorrent();

  // Hooks for new audiobook flow
  const { searchTorrents: searchByAudiobook, isLoading: isSearchingByAudiobook, error: searchByAudiobookError, searchFailures: byAudiobookFailures } = useSearchTorrents();
  const { requestWithTorrent, isLoading: isRequestingWithTorrent, error: requestWithTorrentError } = useRequestWithTorrent();

  // Hooks for ebook flow (request ID-based - admin)
  const { searchEbooks, isLoading: isSearchingEbooks, error: searchEbooksError, searchFailures: ebookFailures } = useInteractiveSearchEbook();
  const { selectEbook, isLoading: isSelectingEbook, error: selectEbookError } = useSelectEbook();

  // Hooks for ebook flow (ASIN-based - user)
  const { searchEbooks: searchEbooksByAsin, isLoading: isSearchingEbooksByAsin, error: searchEbooksByAsinError, searchFailures: ebookByAsinFailures } = useInteractiveSearchEbookByAsin();
  const { selectEbook: selectEbookByAsin, isLoading: isSelectingEbookByAsin, error: selectEbookByAsinError } = useSelectEbookByAsin();

  const [results, setResults] = useState<(RankedTorrent & { qualityScore?: number; source?: string; ebookFormat?: string })[]>([]);
  const [confirmTorrent, setConfirmTorrent] = useState<TorrentResult | null>(null);
  const [beforeSelectError, setBeforeSelectError] = useState<string | null>(null);
  const [blockedLookup, setBlockedLookup] = useState<BlockedReleaseLookup>(EMPTY_BLOCKED_LOOKUP);

  // Per locked decision #3, interactive search is NOT filtered — it shows
  // everything; we just mark blocked rows visually so admins know. The admin
  // endpoint enforces auth/role; non-admin users silently get a 403 and no
  // badges are rendered. We only attempt the fetch when we have a requestId
  // (the ASIN-based ebook flow has no per-request blocklist context).
  const canFetchBlocklist = !!requestId && isOpen;
  const [searchTitle, setSearchTitle] = useState(customSearchTerms || audiobook.title);
  const [isCustomConfirming, setIsCustomConfirming] = useState(false);
  const [expandedGuids, setExpandedGuids] = useState<Set<string>>(() => new Set());

  // The running confirm (#542): one at a time; backing out (Esc, close) clears it, so a run
  // still saving the mark stops before select-torrent
  const confirmRunRef = useRef<object | null>(null);
  const handleClose = useCallback(() => { confirmRunRef.current = null; onClose(); }, [onClose]);
  useEffect(() => () => { confirmRunRef.current = null; }, []);

  // Determine which mode we're in
  const isEbookMode = searchMode === 'ebook';
  const hasRequestId = !!requestId;
  const hasAsin = !!asin;
  const useAsinMode = isEbookMode && hasAsin && !hasRequestId;

  // Loading/error state based on mode
  const isSearching = isEbookMode
    ? (useAsinMode ? isSearchingEbooksByAsin : isSearchingEbooks)
    : (hasRequestId ? isSearchingByRequest : isSearchingByAudiobook);
  const isDownloading = isCustomConfirming
    ? true
    : replaceIssueId
      ? isReplacing
      : isEbookMode
        ? (useAsinMode ? isSelectingEbookByAsin : isSelectingEbook)
        : (hasRequestId ? isSelectingTorrent : isRequestingWithTorrent);
  const error = beforeSelectError || (replaceIssueId
    ? (replaceError || (hasRequestId ? searchByRequestError : searchByAudiobookError))
    : isEbookMode
      ? (useAsinMode ? (searchEbooksByAsinError || selectEbookByAsinError) : (searchEbooksError || selectEbookError))
      : (hasRequestId
          ? (searchByRequestError || selectTorrentError)
          : (searchByAudiobookError || requestWithTorrentError)));

  // Some or all indexer searches failed (#522): shown instead of a bare "nothing found"
  const searchFailures = isEbookMode
    ? (useAsinMode ? ebookByAsinFailures : ebookFailures)
    : (hasRequestId ? byRequestFailures : byAudiobookFailures);
  const allSearchesFailed = !!searchFailures && searchFailures.failed >= searchFailures.total;

  useEffect(() => {
    if (!canFetchBlocklist) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetchWithAuth(
          `/api/admin/blocklist/by-request/${requestId}`
        );
        if (!response.ok) {
          // 403 (non-admin via API token, etc.) silently leaves badge off.
          return;
        }
        const data: {
          entries: Array<{ releaseName: string; releaseHash: string | null; reason: string }>;
        } = await response.json();
        if (cancelled) return;
        const byKey = new Map<string, string>();
        const byHash = new Map<string, string>();
        for (const entry of data.entries) {
          byKey.set(normalizeReleaseKey(entry.releaseName), entry.reason);
          if (entry.releaseHash) byHash.set(entry.releaseHash.toLowerCase(), entry.reason);
        }
        setBlockedLookup({ byKey, byHash });
      } catch {
        // Network errors — leave badge off rather than disrupt search UI.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canFetchBlocklist, requestId]);

  // ESC key and body scroll lock
  // ESC dismisses confirmation first, then closes modal
  useEffect(() => {
    if (!isOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (confirmTorrent) {
          confirmRunRef.current = null;
          setConfirmTorrent(null);
        } else {
          handleClose();
        }
      }
    };
    document.addEventListener('keydown', handleEsc);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handleEsc);
      document.body.style.overflow = '';
    };
  }, [isOpen, handleClose, confirmTorrent]);

  const fetchResults = async () => {
    try {
      let data;
      if (isEbookMode) {
        const customTitle = searchTitle !== audiobook.title ? searchTitle : undefined;
        if (useAsinMode && asin) {
          data = await searchEbooksByAsin(asin, customTitle);
        } else if (requestId) {
          data = await searchEbooks(requestId, customTitle);
        } else {
          console.error('Ebook search requires either requestId or asin');
          return;
        }
      } else if (hasRequestId) {
        const customTitle = searchTitle !== audiobook.title ? searchTitle : undefined;
        data = await searchByRequestId(requestId, customTitle);
      } else {
        const audiobookAsin = fullAudiobook?.asin || asin;
        data = await searchByAudiobook(searchTitle, audiobook.author, audiobookAsin, searchTitle !== audiobook.title,
          ...(preferredLanguage ? [preferredLanguage] as const : []));
      }
      setResults(data || []);
    } catch (err) {
      console.error('Search failed:', err);
    }
  };

  // Once per opening. Editing the query only searches on Enter or the Search button.
  const initialSearch = useEffectEvent(fetchResults);
  useEffect(() => {
    // Skip an abandoned mount (including React's development-only effect replay).
    let active = true;
    queueMicrotask(() => {
      if (active) void initialSearch();
    });
    return () => { active = false; };
  }, []);

  const performSearch = () => {
    setResults([]);
    setExpandedGuids(new Set());
    return fetchResults();
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') performSearch();
  };

  const handleDownloadClick = (torrent: TorrentResult) => {
    setConfirmTorrent(torrent);
  };

  const handleConfirmDownload = async () => {
    if (!confirmTorrent || confirmRunRef.current) return;
    const run = {};
    confirmRunRef.current = run;
    let outcome: { needsApproval?: boolean } | undefined;
    setBeforeSelectError(null);
    try {
      if (onConfirm) {
        // Custom confirm handler (e.g., admin approve-with-torrent flow)
        setIsCustomConfirming(true);
        await onConfirm(confirmTorrent);
      } else if (replaceIssueId) {
        // Reported issue replacement flow
        await replaceWithTorrent(replaceIssueId, confirmTorrent);
      } else if (isEbookMode) {
        let result: { needsApproval?: boolean } | undefined;
        if (useAsinMode && asin) {
          result = await selectEbookByAsin(asin, confirmTorrent);
        } else if (requestId) {
          result = await selectEbook(requestId, confirmTorrent);
        } else {
          throw new Error('Request ID or ASIN required for ebook selection');
        }
        outcome = { needsApproval: result?.needsApproval === true };
      } else if (hasRequestId) {
        if (beforeSelect) {
          setIsCustomConfirming(true); // Download and Cancel stay disabled while the mark saves
          await beforeSelect().catch((err: unknown) => {
            setBeforeSelectError(err instanceof Error ? err.message : String(err));
            throw err;
          });
          if (confirmRunRef.current !== run) return; // backed out while it saved
        }
        await selectTorrent(requestId, confirmTorrent);
      } else {
        if (!fullAudiobook) throw new Error('Audiobook data required to create request');
        await requestWithTorrent(fullAudiobook, confirmTorrent, { explicit, ...(preferredLanguage && { preferredLanguage }) });
      }
      onSuccess?.(outcome);
      setConfirmTorrent(null);
      onClose();
    } catch (err) {
      console.error('Failed to download:', err);
      setConfirmTorrent(null);
    } finally {
      if (confirmRunRef.current === run) confirmRunRef.current = null;
      setIsCustomConfirming(false);
    }
  };

  // UI text based on mode
  const modalTitle = isEbookMode ? 'Find Ebook' : 'Find Audiobook';
  const noResultsText = isEbookMode ? 'No ebooks found' : 'No results found';
  const resultCountText = (count: number) =>
    isEbookMode
      ? `${count} ebook${count !== 1 ? 's' : ''} found`
      : `${count} result${count !== 1 ? 's' : ''} found`;
  const confirmModalTitle = isEbookMode ? 'Download Ebook' : 'Confirm Download';
  return {
    handleClose, modalTitle, searchTitle, setSearchTitle, handleSearchKeyDown, isSearching,
    performSearch, error, searchFailures, results, allSearchesFailed, noResultsText, isEbookMode,
    expandedGuids, setExpandedGuids, isDownloading, handleDownloadClick, resultCountText,
    confirmTorrent, setConfirmTorrent, confirmModalTitle, handleConfirmDownload,
    blockedReasonFor: (result: RankedTorrent) => resolveBlockedReason(result, blockedLookup),
  };
}

function resolveBlockedReason(
  result: RankedTorrent & { source?: string },
  lookup: BlockedReleaseLookup
): string | null {
  if (lookup.byKey.size === 0 && lookup.byHash.size === 0) return null;
  const byName = lookup.byKey.get(normalizeReleaseKey(result.title));
  if (byName) return byName;
  if (result.infoHash) {
    const byHash = lookup.byHash.get(result.infoHash.toLowerCase());
    if (byHash) return byHash;
  }
  return null;
}

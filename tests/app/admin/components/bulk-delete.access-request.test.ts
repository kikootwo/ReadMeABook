/**
 * Component: Bulk delete with access requests in the selection (#624)
 * Documentation: documentation/admin-features/bulk-request-actions.md
 *
 * An access request points at the library book's own record, so the list route marks it inLibrary
 * (deleteTouchesLibrary): bulk delete skips it with the in-library reason and says so before and
 * after the run. Access requests are removed one at a time from the row menu.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/utils/api', () => ({ fetchWithAuth: vi.fn() }));

import { appliesTo, bulkCounts, notEligibleReason, SKIP_REASONS, type BulkRow, type BulkSummary } from '@/app/admin/components/bulk-actions';
import { confirmText, resultText } from '@/app/admin/components/bulk-action-text';
import { deleteTouchesLibrary } from '@/lib/utils/delete-touches-library';

// The library book's record, as an access request carries it (the same audiobook row as the request that delivered it)
const libraryBook = { filePath: '/media/Made Up/Keepwords', absItemId: 'li_made_up', plexGuid: null };
const accessRow = (id: string): BulkRow => ({
  requestId: id,
  title: `Keepwords ${id}`,
  status: id.endsWith('denied') ? 'denied' : 'available',
  type: 'audiobook',
  inLibrary: deleteTouchesLibrary({ type: 'audiobook', status: 'available', audiobook: libraryBook }, false),
});
const failedRow = (id: string): BulkRow => ({
  requestId: id, title: `Made Up ${id}`, status: 'failed', type: 'audiobook',
  inLibrary: deleteTouchesLibrary({ type: 'audiobook', status: 'failed', audiobook: { filePath: null, absItemId: null, plexGuid: null } }, false),
});

describe('bulk delete with access requests selected', () => {
  const selection = [failedRow('f1'), failedRow('f2'), accessRow('a1'), accessRow('a2-denied')];

  it('the list route marks an access request inLibrary, so bulk delete does not apply to it', () => {
    expect(selection.map((r) => r.inLibrary)).toEqual([false, false, true, true]);
    expect(selection.map((r) => appliesTo('delete', r))).toEqual([true, true, false, false]);
    expect(bulkCounts(selection).delete).toBe(2);
    expect(notEligibleReason('delete')).toBe(SKIP_REASONS.inLibrary);
  });

  it('the confirm says nothing in the library is touched and the access requests are skipped', () => {
    const c = confirmText('delete', selection);

    expect(c).toMatchObject({ title: 'Delete 2 requests?', confirmLabel: 'Delete 2' });
    expect(c.lines[0]).toBe('Their downloads go too, unless still seeding or shared. Nothing in your library is touched: 2 books already in it are skipped.');
  });

  it('the result counts them as skipped in your library, each with the reason', () => {
    const skipped = selection.filter((r) => !appliesTo('delete', r)).map((r) => ({ id: r.requestId, title: r.title, result: 'skipped' as const, reason: notEligibleReason('delete') }));
    const summary: BulkSummary = {
      action: 'delete', total: 2, stopped: false, notStarted: [], preSkipped: skipped,
      outcomes: [{ id: 'f1', title: 'Made Up f1', result: 'done' }, { id: 'f2', title: 'Made Up f2', result: 'done' }],
    };
    const t = resultText(summary);

    expect(t.lines).toEqual(['Deleted 2.', '2 in your library skipped.']);
    expect(t.details).toEqual([`Keepwords a1: ${SKIP_REASONS.inLibrary}`, `Keepwords a2-denied: ${SKIP_REASONS.inLibrary}`]);
  });

  it('a selection of access requests only: nothing to delete', () => {
    const only = [accessRow('a1'), accessRow('a2-denied')];

    expect(bulkCounts(only).delete).toBe(0);
  });
});

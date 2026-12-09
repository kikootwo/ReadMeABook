/**
 * Component: Discord texts for access requests (#624)
 * Documentation: documentation/integrations/discord-bot.md
 *
 * Every text is true in every case: the approval message marks an access request; the Approve reply
 * says nothing was downloaded and claims Audiobookshelf access only when the tag was written; /request
 * answers access requested / granted / unavailable with fixed texts.
 */

import { describe, expect, it } from 'vitest';
import { approvalBody, type CardRequest } from '@/lib/services/discord/cards/discord-card-embeds';
import { approvalReplyText } from '@/lib/services/discord/approval/discord-approval-handler';
import { audiobookResultText } from '@/lib/services/discord/request/discord-request-replies';
import type { ApprovalResult } from '@/lib/services/request-approval.service';

const card = (over: Partial<CardRequest> = {}): CardRequest => ({
  id: '0b6f2c1e-4d6a-4c1e-9a8b-1f2e3d4c5b6a', status: 'awaiting_approval', type: 'audiobook', deletedAt: null, discordCards: null,
  audiobook: { title: 'Held', author: 'A', narrator: null, coverArtUrl: null }, user: { plexUsername: 'carol', discordUserId: null }, ...over,
});
const granted = (accessTagged: boolean) => ({
  ok: true, action: 'approve', status: 'available', accessGranted: true, accessTagged, isEbook: false, pickSource: null, droppedPickReason: null, releaseDate: null, request: {},
}) as unknown as ApprovalResult;

describe('Discord texts for access requests (#624)', () => {
  it('the approval message marks an access request; a normal one is unchanged', () => {
    expect(approvalBody(card({ accessRequest: true }), '').content).toBe('An access request needs approval: the book is already in the library; nothing is downloaded while it is there.');
    expect(approvalBody(card(), '').content).toBe('A request needs approval.');
    expect(approvalBody(card({ accessRequest: false }), '').content).toBe('A request needs approval.');
  });

  it('Approve reply: nothing downloaded; Audiobookshelf access claimed only when the tag was written', () => {
    expect(approvalReplyText(granted(true))).toBe('Approved. The book was already in the library, so nothing was downloaded. Access was granted in Audiobookshelf.');
    expect(approvalReplyText(granted(false))).toBe('Approved. The book was already in the library, so nothing was downloaded.');
  });

  it('/request: access requested, access granted (with and without the tag) and access_unavailable', () => {
    const access = (status: string) => ({ id: 'r', status, accessRequest: true });
    expect(audiobookResultText({ success: true, request: access('awaiting_approval') }))
      .toBe('Access requested. The book is already in the library; an admin needs to approve it. Nothing is downloaded while it is there.');
    expect(audiobookResultText({ success: true, request: access('available'), accessTagged: true }))
      .toBe('Access granted. The book was already in the library, so nothing was downloaded. Access was granted in Audiobookshelf.');
    expect(audiobookResultText({ success: true, request: access('available'), accessTagged: false }))
      .toBe('Access granted. The book was already in the library, so nothing was downloaded.');
    expect(audiobookResultText({ success: false, reason: 'access_unavailable', message: 'x' }))
      .toBe("This audiobook is already in the library, but access can't be requested for your account here. Ask an admin.");
    expect(audiobookResultText({ success: true, request: { id: 'r', status: 'awaiting_approval' } }))
      .toBe('Requested. An admin needs to approve it before it downloads.');
  });
});

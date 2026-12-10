/**
 * Component: Admin Settings Helpers - indexer server save (type re-check, unconfirmed type)
 * Documentation: documentation/settings-pages.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '@/app/admin/settings/lib/types';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/utils/api', () => ({ fetchWithAuth: fetchWithAuthMock }));

const json = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body });
const settingsWith = (prowlarr: Record<string, unknown>) =>
  ({ prowlarr: { url: 'http://hydra.invalid:5076', apiKey: '••••••••', serverType: 'prowlarr', ...prowlarr }, indexerOptions: { skipUnreleased: true } }) as unknown as Settings;
const NO_INDEXERS = { indexerPlan: { saveIndexers: false, allowEmpty: false, saveFlags: false } };
const UNCONFIRMED = 'Settings saved, but the server did not answer, so its type was not checked. On the Indexers tab, test the connection, then save again.';

const putBody = () => JSON.parse(String((fetchWithAuthMock.mock.calls[0][1] as RequestInit).body));

describe('indexer server save', () => {
  beforeEach(() => fetchWithAuthMock.mockReset());

  it('sends redetect only when the last test found the other type, and never the client-only fields', async () => {
    fetchWithAuthMock.mockResolvedValue(json({ success: true, serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true }));
    const { saveTabSettings } = await import('@/app/admin/settings/lib/helpers');

    const result = await saveTabSettings('prowlarr', settingsWith({ redetect: true }), [], [], NO_INDEXERS);
    expect(putBody()).toEqual({ url: 'http://hydra.invalid:5076', apiKey: '••••••••', redetect: true });
    expect(result.indexerServer).toEqual({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: '' });

    fetchWithAuthMock.mockClear();
    await saveTabSettings('prowlarr', settingsWith({}), [], [], NO_INDEXERS);
    expect(putBody()).toEqual({ url: 'http://hydra.invalid:5076', apiKey: '••••••••' });
  });

  it('returns the server message when the type could not be confirmed', async () => {
    fetchWithAuthMock.mockResolvedValue(json({ success: true, message: UNCONFIRMED, serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: false }));
    const { saveTabSettings } = await import('@/app/admin/settings/lib/helpers');

    const result = await saveTabSettings('prowlarr', settingsWith({ redetect: true }), [], [], NO_INDEXERS);
    expect(result.indexerServer).toEqual({ serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: false, message: UNCONFIRMED });
  });

  it('shows a refused URL as the route returned it', async () => {
    fetchWithAuthMock.mockResolvedValue(json({ error: 'The URL must not contain a query (?) or a fragment (#)' }, false, 400));
    const { saveTabSettings } = await import('@/app/admin/settings/lib/helpers');

    await expect(saveTabSettings('prowlarr', settingsWith({ url: 'http://hydra.invalid:5076/?x=1' }), [], [], NO_INDEXERS)).rejects.toThrow(
      'The URL must not contain a query (?) or a fragment (#)'
    );
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it('shows the indexer list refusal (409) as the route returned it', async () => {
    const REFUSED = 'Add the indexer of this Newznab server (id 1) before saving';
    fetchWithAuthMock
      .mockResolvedValueOnce(json({ success: true, serverType: 'newznab', indexersCleared: false, serverTypeConfirmed: true }))
      .mockResolvedValueOnce(json({ success: false, error: REFUSED }, false, 409));
    const { saveTabSettings } = await import('@/app/admin/settings/lib/helpers');

    await expect(
      saveTabSettings('prowlarr', settingsWith({ serverType: 'newznab' }), [{ id: 4, name: 'Old', protocol: 'torrent', priority: 10 } as never], [], {
        indexerPlan: { saveIndexers: true, allowEmpty: false, saveFlags: false },
      })
    ).rejects.toThrow(REFUSED);
  });

  it('keeps redetect after a save only while the type is unconfirmed, and stores the saved type', async () => {
    const { withSavedServerType } = await import('@/app/admin/settings/lib/helpers');
    const settings = settingsWith({ redetect: true });

    const confirmed = withSavedServerType(settings, { serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true, message: '' });
    expect(confirmed.prowlarr).toEqual({ url: 'http://hydra.invalid:5076', apiKey: '••••••••', serverType: 'newznab' });

    const unconfirmed = withSavedServerType(settings, { serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: false, message: UNCONFIRMED });
    expect(unconfirmed.prowlarr).toEqual({ url: 'http://hydra.invalid:5076', apiKey: '••••••••', serverType: 'prowlarr', redetect: true });
  });
});

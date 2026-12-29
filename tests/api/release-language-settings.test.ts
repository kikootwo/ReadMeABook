/**
 * Component: Indexer options API release language settings
 * Documentation: documentation/settings-pages.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { defaultReleaseLanguage, RELEASE_LANGUAGE_KEY } from '@/lib/utils/release-language-settings';
import { GET, PUT } from '@/app/api/admin/settings/indexer-options/route';

const service = vi.hoisted(() => ({ get: vi.fn(), setManyAtomic: vi.fn() }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => service }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: NextRequest, next: (request: NextRequest) => Promise<Response>) => next(req),
  requireAdmin: (req: NextRequest, next: (request: NextRequest) => Promise<Response>) => next(req),
}));

const url = 'http://localhost/api/admin/settings/indexer-options';
const put = (releaseLanguage?: unknown) => PUT(new NextRequest(url, {
  method: 'PUT', body: JSON.stringify({ skipUnreleased: false, releaseLanguage }),
}));
const filter = { ...defaultReleaseLanguage, enabled: true, preferred: 'fr', mode: 'strict' };

describe('indexer release language settings', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    service.get.mockImplementation(async key => store.get(key));
    service.setManyAtomic.mockImplementation(async updates => {
      for (const { key, value } of updates) store.set(key, value);
    });
  });

  it('starts disabled and persists both settings in one transaction', async () => {
    expect(await (await GET(new NextRequest(url))).json()).toEqual({ skipUnreleased: true, releaseLanguage: defaultReleaseLanguage });
    expect((await put(filter)).status).toBe(200);
    expect(service.setManyAtomic).toHaveBeenCalledTimes(1);
    expect(service.setManyAtomic.mock.calls[0][0]).toContainEqual(expect.objectContaining({ key: RELEASE_LANGUAGE_KEY }));
    expect(await (await GET(new NextRequest(url))).json()).toEqual({ skipUnreleased: false, releaseLanguage: filter });
  });

  it('leaves the filter untouched on a legacy PUT', async () => {
    await put(filter);
    await put();
    expect((await (await GET(new NextRequest(url))).json()).releaseLanguage).toEqual(filter);
  });

  it.each([{ enabled: 'yes' }, { mode: 'aggressive' }, { preferred: 'xx' }, { showIndicators: 1 },
    { allowUnknown: null }, { excludedTerms: 'x'.repeat(1001) }, { unknownKey: true }])(
    'rejects invalid data before changing either setting (%#)', async invalid => {
      expect((await put({ ...filter, ...invalid })).status).toBe(400);
      expect(service.setManyAtomic).not.toHaveBeenCalled();
    }
  );
});

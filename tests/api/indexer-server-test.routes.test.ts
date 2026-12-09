/**
 * Component: Test Connection routes with a Newznab server (admin settings and setup wizard)
 * Documentation: documentation/phase3/newznab.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const prowlarrMock = vi.hoisted(() => ({ getIndexers: vi.fn() }));
const newznabMock = vi.hoisted(() => ({ probeCaps: vi.fn(), listIndexers: vi.fn() }));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, handler: (r: unknown) => unknown) => handler(req),
  requireAdmin: (_req: unknown, handler: () => unknown) => handler(),
  requireSetupIncomplete: (req: unknown, handler: (r: unknown) => unknown) => handler(req),
}));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => ({ get: async () => null }) }));
vi.mock('@/lib/integrations/prowlarr.service', () => ({
  ProwlarrIndexerListError: class extends Error {
    constructor(readonly answered: boolean) {
      super('Failed to get indexers from Prowlarr');
    }
  },
  ProwlarrService: class {
    getIndexers = prowlarrMock.getIndexers;
  },
}));
vi.mock('@/lib/integrations/newznab.service', () => ({
  NEWZNAB_DETECT_TIMEOUT: 15000,
  NewznabRedirectError: class extends Error {},
  NewznabBackend: class {
    probeCaps = newznabMock.probeCaps;
    listIndexers = newznabMock.listIndexers;
  },
}));

const ROUTES = [
  ['admin settings', '@/app/api/admin/settings/test-prowlarr/route'],
  ['setup wizard', '@/app/api/setup/test-prowlarr/route'],
] as const;

const post = async (route: string, url: string) => {
  const { POST } = await import(route);
  const response = await POST({ json: async () => ({ url, apiKey: 'key-123' }) } as never);
  return { status: response.status, payload: await response.json() };
};

describe.each(ROUTES)('Test Connection (%s)', (_name, route) => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports a Newznab server with its one indexer when the address answers caps', async () => {
    const { ProwlarrIndexerListError } = await import('@/lib/integrations/prowlarr.service');
    prowlarrMock.getIndexers.mockRejectedValueOnce(new ProwlarrIndexerListError(true));
    newznabMock.probeCaps.mockResolvedValueOnce({ title: 'Test Hydra' });
    newznabMock.listIndexers.mockResolvedValueOnce([
      { id: 1, name: 'Test Hydra', enable: true, protocol: 'usenet', priority: 25, capabilities: { supportsRss: true } },
    ]);

    const { payload } = await post(route, 'http://hydra.test:5076');

    expect(payload).toEqual({
      success: true,
      serverType: 'newznab',
      serverName: 'Test Hydra',
      indexerCount: 1,
      totalIndexers: 1,
      indexers: [{ id: 1, name: 'Test Hydra', protocol: 'usenet', supportsRss: true }],
    });
  });

  it('keeps the Prowlarr error text when the address answers but is no Newznab server', async () => {
    const { ProwlarrIndexerListError } = await import('@/lib/integrations/prowlarr.service');
    prowlarrMock.getIndexers.mockRejectedValueOnce(new ProwlarrIndexerListError(true));
    newznabMock.probeCaps.mockResolvedValueOnce(null);

    const { status, payload } = await post(route, 'http://prowlarr.test:9696');

    expect(status).toBe(500);
    expect(payload.error).toBe('Failed to get indexers from Prowlarr');
    expect(newznabMock.listIndexers).not.toHaveBeenCalled();
  });

  it('asks no caps when the address does not answer', async () => {
    const { ProwlarrIndexerListError } = await import('@/lib/integrations/prowlarr.service');
    prowlarrMock.getIndexers.mockRejectedValueOnce(new ProwlarrIndexerListError(false));

    const { status } = await post(route, 'http://prowlarr.test:9696');

    expect(status).toBe(500);
    expect(newznabMock.probeCaps).not.toHaveBeenCalled();
  });

  it('refuses a URL with a query or a fragment', async () => {
    for (const url of ['http://hydra.test:5076/?x=1', 'http://hydra.test:5076/#frag']) {
      expect((await post(route, url)).status).toBe(400);
    }
    expect(prowlarrMock.getIndexers).not.toHaveBeenCalled();
  });
});

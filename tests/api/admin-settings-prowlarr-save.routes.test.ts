/**
 * Component: Admin Prowlarr Settings save (server type detection and indexer clearing)
 * Documentation: documentation/phase3/newznab.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const MASK = '••••••••';
interface Upsert { where: { key: string }; update: { value: string } }
const config = vi.hoisted(() => ({ values: {} as Record<string, string | null> }));
const upsertMock = vi.hoisted(() => vi.fn((args: Upsert) => ({ op: args })));
const transactionMock = vi.hoisted(() => vi.fn(async (ops: unknown[]) => ops));
const clearCacheMock = vi.hoisted(() => vi.fn());
const detectMock = vi.hoisted(() => vi.fn());
const invalidateMock = vi.hoisted(() => vi.fn());
/** Whether the probed address answered at all (only read when the type was not confirmed) */
const probe = vi.hoisted(() => ({ answered: true }));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, handler: (r: unknown) => unknown) => handler(req),
  requireAdmin: (_req: unknown, handler: () => unknown) => handler(),
}));
vi.mock('@/lib/db', () => ({ prisma: { configuration: { upsert: upsertMock }, $transaction: transactionMock } }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (key: string) => config.values[key] ?? null, clearCache: clearCacheMock }),
}));
vi.mock('@/lib/services/encryption.service', () => ({
  getEncryptionService: () => ({ encrypt: (v: string) => `enc:${v}`, isEncryptedFormat: () => false, decrypt: (v: string) => v }),
}));
vi.mock('@/lib/integrations/indexer-server-detect', () => ({
  detectIndexerServer: async (url: string, key: string) => {
    const serverType = await detectMock(url, key);
    return { serverType, answered: serverType !== null || probe.answered };
  },
}));
vi.mock('@/lib/integrations/prowlarr.service', () => ({ invalidateProwlarrService: invalidateMock }));

const json = (body: unknown) => ({ json: async () => body }) as never;
const written = () => Object.fromEntries(upsertMock.mock.calls.map(([args]) => [args.where.key, args.update.value]));

async function save(body: Record<string, unknown>) {
  const { PUT } = await import('@/app/api/admin/settings/prowlarr/route');
  const response = await PUT(json(body));
  return { status: response.status, payload: await response.json() };
}

describe('PUT /api/admin/settings/prowlarr: server type', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probe.answered = true;
    config.values = { prowlarr_url: 'http://prowlarr.test:9696', prowlarr_api_key: 'key-123', prowlarr_indexers: '[{"id":4}]' };
  });

  it('contacts nothing and writes no type when the URL and key are unchanged', async () => {
    const { status, payload } = await save({ url: 'http://prowlarr.test:9696/', apiKey: MASK });
    expect(status).toBe(200);
    expect(detectMock).not.toHaveBeenCalled();
    expect(written()).toEqual({ prowlarr_url: 'http://prowlarr.test:9696/' });
    expect(payload).toMatchObject({ success: true, serverType: 'prowlarr', indexersCleared: false, serverTypeConfirmed: true });
  });

  it('stores newznab, clears the saved indexers and caches, all in one transaction, when a new URL is a Newznab server', async () => {
    detectMock.mockResolvedValueOnce('newznab');
    const { payload } = await save({ url: 'http://hydra.test:5076', apiKey: 'key-456' });
    expect(detectMock).toHaveBeenCalledWith('http://hydra.test:5076', 'key-456');
    expect(written()).toEqual({
      prowlarr_url: 'http://hydra.test:5076',
      prowlarr_api_key: 'enc:key-456',
      prowlarr_server_type: 'newznab',
      prowlarr_indexers: '[]',
    });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(transactionMock.mock.calls[0][0]).toHaveLength(4);
    for (const key of ['prowlarr_url', 'prowlarr_api_key', 'prowlarr_server_type', 'prowlarr_indexers']) {
      expect(clearCacheMock).toHaveBeenCalledWith(key);
    }
    expect(invalidateMock).toHaveBeenCalled();
    expect(payload).toMatchObject({ serverType: 'newznab', indexersCleared: true, serverTypeConfirmed: true });
  });

  it('keeps the stored type and indexers when the new address does not answer', async () => {
    config.values.prowlarr_server_type = 'newznab';
    detectMock.mockResolvedValueOnce(null);
    probe.answered = false;
    const { status, payload } = await save({ url: 'http://elsewhere.test:5076', apiKey: 'key-456' });
    expect(status).toBe(200);
    expect(written()).toEqual({ prowlarr_url: 'http://elsewhere.test:5076', prowlarr_api_key: 'enc:key-456', prowlarr_server_type_unconfirmed: 'true' });
    expect(payload).toMatchObject({ serverType: 'newznab', indexersCleared: false, serverTypeConfirmed: false });
    expect(payload.message).toBe('Settings saved, but the server did not answer, so its type was not checked. On the Indexers tab, test the connection, then save again.');
  });

  it('says the type could not be confirmed when the server answered but did not confirm it (for example a refused key)', async () => {
    detectMock.mockResolvedValueOnce(null);
    const { status, payload } = await save({ url: 'http://hydra.test:5076', apiKey: 'key-456' });
    expect(status).toBe(200);
    expect(written()).toMatchObject({ prowlarr_server_type_unconfirmed: 'true' });
    expect(payload).toMatchObject({ success: true, serverTypeConfirmed: false });
    expect(payload.message).toBe("Settings saved, but the server's type could not be confirmed. On the Indexers tab, test the connection, then save again.");
  });

  it('keeps the saved indexers when the type stays the same, and writes no type row for Prowlarr', async () => {
    detectMock.mockResolvedValueOnce('prowlarr');
    const { payload } = await save({ url: 'http://prowlarr2.test:9696', apiKey: 'key-456' });
    expect(Object.keys(written())).toEqual(['prowlarr_url', 'prowlarr_api_key']);
    expect(payload).toMatchObject({ serverType: 'prowlarr', indexersCleared: false });
  });

  it('probes again on redetect with an unchanged URL and key, and flips only on a confirmed answer', async () => {
    config.values.prowlarr_server_type = 'newznab';
    detectMock.mockResolvedValueOnce(null);
    let result = await save({ url: 'http://prowlarr.test:9696', apiKey: MASK, redetect: true });
    expect(detectMock).toHaveBeenCalledWith('http://prowlarr.test:9696', 'key-123');
    expect(written()).toEqual({ prowlarr_url: 'http://prowlarr.test:9696', prowlarr_server_type_unconfirmed: 'true' });
    expect(result.payload.serverType).toBe('newznab');

    upsertMock.mockClear();
    detectMock.mockResolvedValueOnce('prowlarr');
    result = await save({ url: 'http://prowlarr.test:9696', apiKey: MASK, redetect: true });
    expect(written()).toEqual({ prowlarr_url: 'http://prowlarr.test:9696', prowlarr_server_type: 'prowlarr', prowlarr_indexers: '[]' });
    expect(result.payload).toMatchObject({ serverType: 'prowlarr', indexersCleared: true });
  });

  it('probes on every save while the type is unconfirmed: a move to a Prowlarr that was down ends as Prowlarr', async () => {
    config.values = { prowlarr_url: 'http://hydra.test:5076', prowlarr_api_key: 'key-123', prowlarr_server_type: 'newznab', prowlarr_indexers: '[{"id":1}]' };
    const apply = () => {
      for (const [key, value] of Object.entries(written())) config.values[key] = key === 'prowlarr_api_key' ? value.replace(/^enc:/, '') : value;
      upsertMock.mockClear();
    };

    detectMock.mockResolvedValueOnce(null); // the new Prowlarr is down
    let result = await save({ url: 'http://prowlarr.test:9696', apiKey: 'key-456' });
    expect(result.payload).toMatchObject({ serverType: 'newznab', serverTypeConfirmed: false });
    apply();
    expect(config.values.prowlarr_indexers).toBe('[{"id":1}]');
    expect(config.values.prowlarr_server_type).toBe('newznab');
    expect(config.values.prowlarr_server_type_unconfirmed).toBe('true');

    detectMock.mockResolvedValueOnce('prowlarr'); // up again: a plain re-save, nothing changed
    result = await save({ url: 'http://prowlarr.test:9696', apiKey: MASK });
    expect(detectMock).toHaveBeenLastCalledWith('http://prowlarr.test:9696', 'key-456');
    expect(written()).toEqual({
      prowlarr_url: 'http://prowlarr.test:9696',
      prowlarr_server_type: 'prowlarr',
      prowlarr_indexers: '[]',
      prowlarr_server_type_unconfirmed: 'false',
    });
    apply();
    expect(result.payload).toMatchObject({ serverType: 'prowlarr', serverTypeConfirmed: true, indexersCleared: true });

    await save({ url: 'http://prowlarr.test:9696', apiKey: MASK }); // confirmed: back to contacting nothing
    expect(detectMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a redetect value that is not true', async () => {
    await save({ url: 'http://prowlarr.test:9696', apiKey: MASK, redetect: 'yes' });
    expect(detectMock).not.toHaveBeenCalled();
  });

  it('refuses a URL with a query or a fragment and writes nothing', async () => {
    for (const url of ['http://hydra.test:5076/?x=1', 'http://hydra.test:5076/#frag']) {
      const { status } = await save({ url, apiKey: 'key-456' });
      expect(status).toBe(400);
    }
    expect(upsertMock).not.toHaveBeenCalled();
    expect(detectMock).not.toHaveBeenCalled();
  });
});

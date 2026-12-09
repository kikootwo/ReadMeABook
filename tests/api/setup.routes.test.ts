/**
 * Component: Setup API Route Tests
 * Documentation: documentation/testing.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const bcryptMock = vi.hoisted(() => ({
  hash: vi.fn(),
}));
const encryptionMock = vi.hoisted(() => ({
  encrypt: vi.fn((value: string) => `enc-${value}`),
  isEncryptedFormat: vi.fn((value: string) => typeof value === 'string' && value.startsWith('enc-')),
}));
const generateAccessTokenMock = vi.hoisted(() => vi.fn(() => 'access-token'));
const generateRefreshTokenMock = vi.hoisted(() => vi.fn(() => 'refresh-token'));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

vi.mock('bcrypt', () => ({
  default: bcryptMock,
  ...bcryptMock,
}));

vi.mock('@/lib/services/encryption.service', () => ({
  getEncryptionService: () => encryptionMock,
}));

vi.mock('@/lib/utils/jwt', () => ({
  generateAccessToken: generateAccessTokenMock,
  generateRefreshToken: generateRefreshTokenMock,
}));

vi.mock('@/lib/services/scheduler.service', () => ({
  getSchedulerService: () => ({ enableJob: vi.fn() }),
}));

/** The detected type; 'no answer' when the server does not answer at all */
const detectMock = vi.hoisted(() =>
  vi.fn<(url: string, key: string, options?: { prowlarrTimeout?: number }) => Promise<'prowlarr' | 'newznab' | null | 'no answer'>>(
    async () => 'prowlarr'
  )
);
vi.mock('@/lib/integrations/indexer-server-detect', () => ({
  detectIndexerServer: async (url: string, key: string, options?: { prowlarrTimeout?: number }) => {
    const found = await detectMock(url, key, options);
    return found === 'no answer' ? { serverType: null, answered: false } : { serverType: found, answered: true };
  },
}));

describe('Setup routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.scheduledJob.findMany.mockResolvedValue([]);
  });

  it('returns setup status from configuration', async () => {
    prismaMock.configuration.findUnique.mockResolvedValueOnce({ value: 'true' });
    const { GET } = await import('@/app/api/setup/status/route');

    const response = await GET({} as any);
    const payload = await response.json();

    expect(payload.setupComplete).toBe(true);
  });

  it('rejects invalid backend mode on setup completion', async () => {
    const { POST } = await import('@/app/api/setup/complete/route');

    const response = await POST({ json: vi.fn().mockResolvedValue({ backendMode: 'invalid' }) } as any);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toMatch(/Invalid or missing backend mode/);
  });

  it('completes setup for Plex mode and returns tokens', async () => {
    bcryptMock.hash.mockResolvedValue('hashed');
    prismaMock.user.create.mockResolvedValue({
      id: 'admin-1',
      plexId: 'local-admin',
      plexUsername: 'admin',
      plexEmail: null,
      role: 'admin',
      avatarUrl: null,
    });
    prismaMock.configuration.upsert.mockResolvedValue({});
    prismaMock.scheduledJob.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookDateConfig.findFirst.mockResolvedValue(null);

    const { POST } = await import('@/app/api/setup/complete/route');
    const response = await POST({
      json: vi.fn().mockResolvedValue({
        backendMode: 'plex',
        admin: { username: 'admin', password: 'pass' },
        plex: { url: 'http://plex', token: 'token', audiobook_library_id: 'lib', machine_identifier: 'machine' },
        prowlarr: { url: 'http://prowlarr', api_key: 'key', indexers: [{ id: 1 }] },
        downloadClient: { type: 'qbittorrent', url: 'http://qbt', username: 'u', password: 'p' },
        paths: { download_dir: '/downloads', media_dir: '/media' },
      }),
    } as any);
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(payload.accessToken).toBe('access-token');
    expect(prismaMock.configuration.upsert).toHaveBeenCalled();
  });

  it('saves the wizard indexers in the same shape as the settings tab', async () => {
    bcryptMock.hash.mockResolvedValue('hashed');
    prismaMock.user.create.mockResolvedValue({
      id: 'admin-1', plexId: 'local-admin', plexUsername: 'admin', plexEmail: null, role: 'admin', avatarUrl: null,
    });
    prismaMock.configuration.upsert.mockResolvedValue({});
    prismaMock.scheduledJob.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookDateConfig.findFirst.mockResolvedValue(null);
    const torrent = {
      id: 1, name: 'Torrent', protocol: 'torrent', priority: 4, rssEnabled: true,
      audiobookCategories: [3030], ebookCategories: [7020], seedingTimeMinutes: 30, ratioLimit: 1.5,
    };

    const { POST } = await import('@/app/api/setup/complete/route');
    await POST({
      json: vi.fn().mockResolvedValue({
        backendMode: 'plex',
        admin: { username: 'admin', password: 'pass' },
        plex: { url: 'http://plex', token: 'token', audiobook_library_id: 'lib', machine_identifier: 'machine' },
        prowlarr: { url: 'http://prowlarr', api_key: 'key', indexers: [{ ...torrent, supportsRss: true }] },
        downloadClient: { type: 'qbittorrent', url: 'http://qbt', username: 'u', password: 'p' },
        paths: { download_dir: '/downloads', media_dir: '/media' },
      }),
    } as any);

    const call = prismaMock.configuration.upsert.mock.calls.find(([arg]: any[]) => arg.where.key === 'prowlarr_indexers');
    expect(JSON.parse(call![0].create.value)).toEqual([torrent]);
  });

  describe('indexer server type', () => {
    const HYDRA_INDEXER = { id: 1, name: 'Test Hydra', protocol: 'usenet', priority: 10 };
    const complete = async (url: string, indexers: object[] = [HYDRA_INDEXER]) => {
      bcryptMock.hash.mockResolvedValue('hashed');
      prismaMock.user.create.mockResolvedValue({
        id: 'admin-1', plexId: 'local-admin', plexUsername: 'admin', plexEmail: null, role: 'admin', avatarUrl: null,
      });
      prismaMock.configuration.upsert.mockResolvedValue({});
      prismaMock.scheduledJob.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.bookDateConfig.findFirst.mockResolvedValue(null);
      const { POST } = await import('@/app/api/setup/complete/route');
      return POST({
        json: vi.fn().mockResolvedValue({
          backendMode: 'plex',
          admin: { username: 'admin', password: 'pass' },
          plex: { url: 'http://plex', token: 'token', audiobook_library_id: 'lib', machine_identifier: 'machine' },
          prowlarr: { url, api_key: 'key-123', indexers },
          downloadClient: { type: 'qbittorrent', url: 'http://qbt', username: 'u', password: 'p' },
          paths: { download_dir: '/downloads', media_dir: '/media' },
        }),
      } as never);
    };
    const typeWrite = () => prismaMock.configuration.upsert.mock.calls.find(([arg]) => (arg as { where: { key: string } }).where.key === 'prowlarr_server_type');

    it('stores the detected server type with the URL, key and indexers', async () => {
      detectMock.mockResolvedValueOnce('newznab');
      await complete('http://hydra.test:5076');
      expect(detectMock).toHaveBeenCalledWith('http://hydra.test:5076', 'key-123', expect.anything());
      expect(typeWrite()![0].create.value).toBe('newznab');
    });

    it('gives the Prowlarr indexer list the Prowlarr client\'s usual 60 s at setup complete, as Test does', async () => {
      await complete('http://prowlarr.test:9696');
      expect(detectMock).toHaveBeenCalledWith('http://prowlarr.test:9696', 'key-123', { prowlarrTimeout: 60000 });
    });

    const markerWrite = () => prismaMock.configuration.upsert.mock.calls.find(([arg]) => (arg as { where: { key: string } }).where.key === 'prowlarr_server_type_unconfirmed');

    it('marks the type unconfirmed (no type row, so Prowlarr) when the server answered but the type was not confirmed, so the next save probes again', async () => {
      detectMock.mockResolvedValueOnce(null);
      const response = await complete('http://hydra.test:5076');
      expect((await response.json()).success).toBe(true);
      expect(typeWrite()).toBeUndefined();
      expect(markerWrite()![0].create.value).toBe('true');
      expect(prismaMock.configuration.upsert.mock.calls.some(([arg]) => (arg as { where: { key: string } }).where.key === 'prowlarr_url')).toBe(true);
    });

    it('writes no unconfirmed marker when setup complete confirms the type', async () => {
      detectMock.mockResolvedValueOnce('prowlarr');
      await complete('http://prowlarr.test:9696');
      expect(markerWrite()).toBeUndefined();
    });

    const savedIndexerIds = () => {
      const call = prismaMock.configuration.upsert.mock.calls.find(([arg]) => (arg as { where: { key: string } }).where.key === 'prowlarr_indexers');
      return (JSON.parse(call![0].create.value) as Array<{ id: number }>).map((indexer) => indexer.id);
    };
    const OTHER_INDEXER = { id: 7, name: 'Prowlarr indexer', protocol: 'usenet', priority: 10 };

    it('keeps only indexer 1 when the type found at complete is a Newznab server, as the indexers save does', async () => {
      detectMock.mockResolvedValueOnce('newznab');
      await complete('http://hydra.test:5076', [OTHER_INDEXER, HYDRA_INDEXER]);
      expect(savedIndexerIds()).toEqual([1]);
    });

    it('keeps every chosen indexer when the type found at complete is Prowlarr or unconfirmed', async () => {
      detectMock.mockResolvedValueOnce('prowlarr');
      await complete('http://prowlarr.test:9696', [OTHER_INDEXER, HYDRA_INDEXER]);
      expect(savedIndexerIds()).toEqual([7, 1]);
      prismaMock.configuration.upsert.mockClear();
      detectMock.mockResolvedValueOnce(null);
      await complete('http://prowlarr.test:9696', [OTHER_INDEXER, HYDRA_INDEXER]);
      expect(savedIndexerIds()).toEqual([7, 1]);
    });

    it('fails setup with a clear message, writing nothing, when the indexer server does not answer', async () => {
      detectMock.mockResolvedValueOnce('no answer');
      const response = await complete('http://hydra.test:5076');
      expect(response.status).toBe(502);
      expect((await response.json()).error).toBe('The indexer server did not answer. Check that it is running, then try again.');
      expect(prismaMock.configuration.upsert).not.toHaveBeenCalled();
      expect(prismaMock.user.create).not.toHaveBeenCalled();
    });

    it('refuses a URL with a query or a fragment', async () => {
      const response = await complete('http://hydra.test:5076/?x=1');
      expect(response.status).toBe(400);
      expect(detectMock).not.toHaveBeenCalled();
    });
  });

  it('completes setup for Audiobookshelf with both auth methods', async () => {
    bcryptMock.hash.mockResolvedValue('hashed');
    prismaMock.user.create.mockResolvedValue({
      id: 'admin-2',
      plexId: 'local-admin',
      plexUsername: 'admin',
      plexEmail: null,
      role: 'admin',
      avatarUrl: null,
    });
    prismaMock.configuration.upsert.mockResolvedValue({});
    prismaMock.scheduledJob.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookDateConfig.findFirst.mockResolvedValue({ id: 'bookdate-1' });
    prismaMock.bookDateConfig.update.mockResolvedValue({});

    const { POST } = await import('@/app/api/setup/complete/route');
    const response = await POST({
      json: vi.fn().mockResolvedValue({
        backendMode: 'audiobookshelf',
        admin: { username: 'admin', password: 'pass' },
        authMethod: 'both',
        audiobookshelf: {
          server_url: 'http://abs',
          api_token: 'abs-token',
          library_id: 'lib',
          trigger_scan_after_import: true,
        },
        oidc: {
          provider_name: 'OIDC',
          issuer_url: 'https://issuer',
          client_id: 'client-id',
          client_secret: 'client-secret',
          access_control_method: 'open',
          access_group_claim: 'groups',
          access_group_value: '',
          allowed_emails: '[]',
          allowed_usernames: '[]',
          admin_claim_enabled: 'true',
          admin_claim_name: 'groups',
          admin_claim_value: 'admins',
        },
        registration: { require_admin_approval: true },
        prowlarr: { url: 'http://prowlarr', api_key: 'key', indexers: [{ id: 1 }] },
        downloadClient: {
          type: 'qbittorrent',
          url: 'http://qbt',
          username: 'u',
          password: 'p',
          disableSSLVerify: true,
          remotePathMappingEnabled: true,
          remotePath: '/remote',
          localPath: '/local',
        },
        paths: {
          download_dir: '/downloads',
          media_dir: '/media',
          metadata_tagging_enabled: false,
          chapter_merging_enabled: true,
        },
        bookdate: { provider: 'openai', apiKey: 'bd-key', model: 'gpt-4' },
      }),
    } as any);
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(payload.accessToken).toBe('access-token');
    expect(prismaMock.bookDateConfig.update).toHaveBeenCalled();
  });

  it('completes setup for Audiobookshelf without admin user', async () => {
    prismaMock.configuration.upsert.mockResolvedValue({});
    prismaMock.scheduledJob.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookDateConfig.findFirst.mockResolvedValue(null);

    const { POST } = await import('@/app/api/setup/complete/route');
    const response = await POST({
      json: vi.fn().mockResolvedValue({
        backendMode: 'audiobookshelf',
        authMethod: 'oidc',
        audiobookshelf: {
          server_url: 'http://abs',
          api_token: 'abs-token',
          library_id: 'lib',
        },
        oidc: {
          provider_name: 'OIDC',
          issuer_url: 'https://issuer',
          client_id: 'client-id',
          client_secret: 'client-secret',
        },
        prowlarr: { url: 'http://prowlarr', api_key: 'key', indexers: [{ id: 1 }] },
        downloadClient: { type: 'qbittorrent', url: 'http://qbt', username: 'u', password: 'p' },
        paths: { download_dir: '/downloads', media_dir: '/media' },
      }),
    } as any);
    const payload = await response.json();

    expect(payload.success).toBe(true);
    expect(payload.accessToken).toBeUndefined();
  });
});



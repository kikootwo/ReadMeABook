/**
 * Component: Indexer Server Config Writes (URL, key, server type, saved indexers)
 * Documentation: documentation/phase3/newznab.md
 *
 * The server type is decided here only, by the server's own probe, and written
 * together with the URL and key in one transaction:
 * - Admin save: probes when the URL or key changed, the client asks for a re-check
 *   (`redetect`), or an earlier probe could not confirm the type (the unconfirmed marker).
 *   A probe with no confirmed answer writes no type, clears nothing and sets the marker;
 *   a confirmed probe clears it. A confirmed type change clears the saved indexers
 *   (Prowlarr ids mean nothing on a Newznab server, and the reverse).
 * - Setup wizard: the route probes before writing anything and refuses to finish when the
 *   server does not answer; an answered but unconfirmed type is left absent (Prowlarr) and
 *   the unconfirmed marker is set, so the first admin save probes again.
 *   A Newznab server keeps only indexer 1, as the admin indexers save does.
 */

import { prisma } from '@/lib/db';
import { getConfigService } from '@/lib/services/config.service';
import { getEncryptionService } from '@/lib/services/encryption.service';
import { isSameServiceUrl } from '@/lib/utils/saved-credential';
import {
  INDEXER_SERVER_TYPE_KEY,
  INDEXER_SERVER_TYPE_UNCONFIRMED_KEY,
  parseServerType,
  type IndexerServerType,
} from '@/lib/utils/indexer-server-type';
import type { SavedIndexerConfig } from '@/lib/utils/indexer-config';
import { detectIndexerServer } from './indexer-server-detect';

const CONNECTION_KEYS = ['prowlarr_url', 'prowlarr_api_key', INDEXER_SERVER_TYPE_KEY, INDEXER_SERVER_TYPE_UNCONFIRMED_KEY, 'prowlarr_indexers'];

interface ConfigWrite {
  key: string;
  value: string;
  encrypted?: boolean;
}

/** Upsert every write in one transaction, then drop the cached values */
async function writeTogether(writes: ConfigWrite[]): Promise<void> {
  const encryption = getEncryptionService();
  await prisma.$transaction(
    writes.map(({ key, value, encrypted }) => {
      const stored = encrypted ? encryption.encrypt(value) : value;
      const data = encrypted ? { value: stored, encrypted: true } : { value: stored };
      return prisma.configuration.upsert({ where: { key }, update: data, create: { key, ...data } });
    })
  );
  // The whole family, written or not, so the next read (and re-save) sees the database
  const cache = getConfigService();
  for (const key of new Set([...CONNECTION_KEYS, ...writes.map((w) => w.key)])) cache.clearCache(key);
}

export interface AdminIndexerServerSave {
  url: string;
  /** The key to use: typed, or the saved one (`reusedSaved`) */
  secret: string;
  reusedSaved: boolean;
  /** The client's last test found another type than the saved one: probe again */
  redetect?: boolean;
}

export interface IndexerServerSaveResult {
  serverType: IndexerServerType;
  indexersCleared: boolean;
  /** False when a probe ran and got no confirmed answer: the stored type was kept */
  serverTypeConfirmed: boolean;
  /** False only when a probe ran and the address did not answer at all */
  serverAnswered: boolean;
}

/** Admin Settings → Indexers save (PUT /api/admin/settings/prowlarr) */
export async function saveAdminIndexerServer(input: AdminIndexerServerSave): Promise<IndexerServerSaveResult> {
  const config = getConfigService();
  const savedUrl = (await config.get('prowlarr_url')) || process.env.PROWLARR_URL || null;
  const rawType = await config.get(INDEXER_SERVER_TYPE_KEY);
  const storedType = parseServerType(rawType);

  const unconfirmed = (await config.get(INDEXER_SERVER_TYPE_UNCONFIRMED_KEY)) === 'true';

  const probe = unconfirmed || !isSameServiceUrl(input.url, savedUrl) || !input.reusedSaved || input.redetect === true;
  // Detect before writing anything
  const detection = probe ? await detectIndexerServer(input.url, input.secret) : undefined;
  const detected = detection?.serverType;

  const writes: ConfigWrite[] = [{ key: 'prowlarr_url', value: input.url }];
  if (!input.reusedSaved) writes.push({ key: 'prowlarr_api_key', value: input.secret, encrypted: true });

  let serverType = storedType;
  let indexersCleared = false;
  if (detected) {
    serverType = detected;
    // An install without the key that finds Prowlarr keeps having no key (absent reads as Prowlarr)
    if (rawType !== detected && !(rawType === null && detected === 'prowlarr')) {
      writes.push({ key: INDEXER_SERVER_TYPE_KEY, value: detected });
    }
    if (detected !== storedType) {
      writes.push({ key: 'prowlarr_indexers', value: '[]' });
      indexersCleared = true;
    }
  }
  if (detected === null && !unconfirmed) writes.push({ key: INDEXER_SERVER_TYPE_UNCONFIRMED_KEY, value: 'true' });
  if (detected && unconfirmed) writes.push({ key: INDEXER_SERVER_TYPE_UNCONFIRMED_KEY, value: 'false' });

  await writeTogether(writes);
  return { serverType, indexersCleared, serverTypeConfirmed: detected !== null, serverAnswered: detection?.answered ?? true };
}

export interface SetupIndexerServerSave {
  url: string;
  apiKey: string;
  /** The chosen indexers, already in the persisted shape */
  indexers: SavedIndexerConfig[];
  /** The type the route's probe confirmed (`detectIndexerServer`), or null */
  detected: IndexerServerType | null;
}

/** Setup wizard save (POST /api/setup/complete): URL, key, indexers and the detected type */
export async function saveSetupIndexerServer(input: SetupIndexerServerSave): Promise<IndexerServerType> {
  const { detected } = input;
  const writes: ConfigWrite[] = [
    { key: 'prowlarr_url', value: input.url },
    { key: 'prowlarr_api_key', value: input.apiKey, encrypted: true },
    // A Newznab server has one indexer, id 1: other ids are dropped (as PUT /api/admin/settings/prowlarr/indexers does)
    {
      key: 'prowlarr_indexers',
      value: JSON.stringify(detected === 'newznab' ? input.indexers.filter((indexer) => indexer.id === 1) : input.indexers),
    },
  ];
  if (detected) writes.push({ key: INDEXER_SERVER_TYPE_KEY, value: detected });
  // Answered but unconfirmed: marked as an admin save marks it, so the next save probes again
  else writes.push({ key: INDEXER_SERVER_TYPE_UNCONFIRMED_KEY, value: 'true' });
  await writeTogether(writes);
  return detected ?? 'prowlarr';
}

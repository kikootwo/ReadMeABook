/**
 * Component: Indexer Server Type (Prowlarr or a Newznab server)
 * Documentation: documentation/phase3/newznab.md
 *
 * Stored in `configuration` next to prowlarr_url. Only the exact value 'newznab'
 * selects the Newznab backend; absent, empty or any other value reads as Prowlarr,
 * so installs from before this key keep the Prowlarr path with no migration.
 */

export type IndexerServerType = 'prowlarr' | 'newznab';

export const INDEXER_SERVER_TYPE_KEY = 'prowlarr_server_type';

export function parseServerType(value: unknown): IndexerServerType {
  return value === 'newznab' ? 'newznab' : 'prowlarr';
}

// `listPublicRealms` and `listCatalogRealms`: the realm lists the dashboard
// offers, as procedures. The work of `GET /_public-realms` and `GET
// /_catalog-realms`, whose codecs are `handlers/handle-fetch-public-realms.ts`
// and `handlers/handle-fetch-catalog-realms.ts`.
//
// The public realms are the world-readable realms on this server a signed-in
// user may add to the Catalogs section of their dashboard. Each one's display
// fields come from its indexed `realm.json`, so answering mounts none of them.
// The catalog realms are the realms an operator opted in, answered to anyone,
// with each one's realm info.

import {
  fetchCatalogRealms,
  fetchPublicRealmSummaries,
  logger,
  SupportedMimeType,
  type DBAdapter,
  type RealmInfo,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type VirtualNetwork = RealmServerDeps['virtualNetwork'];

export type PublicRealmSummary = Awaited<
  ReturnType<typeof fetchPublicRealmSummaries>
>[number];

export type CatalogRealm = {
  type: 'catalog-realm';
  id: string;
  attributes: RealmInfo;
};

const log = logger('realm-server');

// The call names nothing but its caller, who must be a user.
export const listPublicRealmsDescriptor = {
  name: 'listPublicRealms',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

export const listPublicRealms: ServerProcedure<
  Record<string, never>,
  PublicRealmSummary[],
  'user',
  Pick<RealmServerDeps, 'dbAdapter'>
> = defineProcedure(
  listPublicRealmsDescriptor,
  async (_input, _clearance, { dbAdapter }) =>
    await fetchPublicRealmSummaries(dbAdapter),
);

// The call names nothing; anyone may ask, with a credential or without.
export const listCatalogRealmsDescriptor = {
  name: 'listCatalogRealms',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user-or-anonymous' },
} as const satisfies ServerDescriptor<'user-or-anonymous'>;

export const listCatalogRealms: ServerProcedure<
  Record<string, never>,
  CatalogRealm[],
  'user-or-anonymous',
  Pick<RealmServerDeps, 'dbAdapter' | 'virtualNetwork'>
> = defineProcedure(
  listCatalogRealmsDescriptor,
  async (_input, _clearance, { dbAdapter, virtualNetwork }) =>
    await currentCatalogRealms(dbAdapter, virtualNetwork),
);

// The catalog list changes when an operator opts a realm in or out
// (`/_grafana-set-realm-catalog`), and when a listed realm's `*` grant is added
// or removed. The operator endpoints reset this instance's cache at once; a
// grant changed through the realm's own permissions endpoint shows up when the
// cache expires.
// Peer instances pick the change up when their copy expires.
const CATALOG_REALMS_TTL_MS = 60_000;
let catalogRealms: { realms: CatalogRealm[]; fetchedAt: number } | null = null;
// One refresh at a time: requests that arrive while the cache is being
// refilled wait on the same refresh rather than each starting their own.
let refresh: Promise<CatalogRealm[]> | null = null;
// Bumped by every reset, so a refresh that started before a reset neither
// caches its now-stale list nor clears a newer refresh.
let generation = 0;

async function currentCatalogRealms(
  dbAdapter: DBAdapter,
  virtualNetwork: VirtualNetwork,
): Promise<CatalogRealm[]> {
  if (
    catalogRealms &&
    Date.now() - catalogRealms.fetchedAt <= CATALOG_REALMS_TTL_MS
  ) {
    return catalogRealms.realms;
  }
  if (!refresh) {
    let startedIn = generation;
    refresh = loadCatalogRealms(dbAdapter, virtualNetwork)
      .then((realms) => {
        if (generation === startedIn) {
          catalogRealms = { realms, fetchedAt: Date.now() };
        }
        return realms;
      })
      .finally(() => {
        if (generation === startedIn) {
          refresh = null;
        }
      });
  }
  return refresh;
}

async function loadCatalogRealms(
  dbAdapter: DBAdapter,
  virtualNetwork: VirtualNetwork,
): Promise<CatalogRealm[]> {
  let catalogRealmURLs = await fetchCatalogRealms(dbAdapter);
  return (
    await Promise.all(
      catalogRealmURLs.map(async ({ realm_url: realmURL }) => {
        let realmInfoResponse = await virtualNetwork.handle(
          new Request(`${realmURL}_info`, {
            method: 'QUERY',
            headers: {
              Accept: SupportedMimeType.RealmInfo,
            },
          }),
        );
        if (realmInfoResponse.status != 200) {
          log.warn(
            `Failed to fetch realm info for catalog realm ${realmURL}: ${realmInfoResponse.status}`,
          );
          return null;
        }
        let json = await realmInfoResponse.json();
        return {
          type: 'catalog-realm',
          id: realmURL,
          attributes: json.data.attributes,
        };
      }),
    )
  ).filter(Boolean) as CatalogRealm[];
}

// Drops this instance's cached catalog list, and any refresh in flight, so
// the next request reads it afresh. Also used by tests.
export function resetCatalogRealms() {
  catalogRealms = null;
  refresh = null;
  generation++;
}

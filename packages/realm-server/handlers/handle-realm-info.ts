import type Koa from 'koa';
import type {
  DBAdapter,
  RealmHostURL,
  RealmInfo,
} from '@cardstack/runtime-common';
import {
  logger,
  sanitizeConsumingRealmHeader,
  SupportedMimeType,
  X_BOXEL_CONSUMING_REALM_HEADER,
} from '@cardstack/runtime-common';

import { setContextResponse } from '../middleware/index.ts';
import { getMultiRealmAuthorization } from '../middleware/multi-realm-authorization.ts';
import { resolveRealmsForFederatedRequest } from '../lib/realm-routing.ts';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import { hostURLsOfRealms } from '../lib/realm-host-urls.ts';
import { getPublicReadableRealms } from '../utils/realm-readability.ts';

const log = logger('realm-server');

export default function handleRealmInfo({
  dbAdapter,
  reconciler,
  serverURL,
}: {
  dbAdapter: DBAdapter;
  reconciler: RealmRegistryReconciler;
  serverURL: string;
}): (ctxt: Koa.Context) => Promise<void> {
  return async function (ctxt: Koa.Context) {
    let { realmList } = getMultiRealmAuthorization(ctxt);
    let consumingRealm = sanitizeConsumingRealmHeader(
      ctxt.get(X_BOXEL_CONSUMING_REALM_HEADER),
    );
    let [publicReadableRealms, realmInstances] = await Promise.all([
      getPublicReadableRealms(dbAdapter, realmList),
      resolveRealmsForFederatedRequest(reconciler, realmList, {
        consumingRealm,
        mountTimeoutMs: 2_500,
      }),
    ]);

    // Anyone who may read a realm's info may see its host URLs: a realm is
    // mounted only when a visitor who isn't signed in can read its home page
    // (ADR 033 §1.6, §1.9). When they can't be read, the realms' info is
    // still served, listing none, so the rest of the info doesn't fail with
    // them.
    let hostURLs = new Map<string, RealmHostURL[]>();
    try {
      hostURLs = await hostURLsOfRealms(
        dbAdapter,
        realmInstances.flatMap((realm) => (realm ? [realm.url] : [])),
        serverURL,
      );
    } catch (error) {
      log.warn(`Failed to read host URLs for realm info: ${error}`);
    }

    let infoResults = await Promise.all(
      realmList.map(
        async (
          realmURL,
          i,
        ): Promise<
          { id: string; type: 'realm-info'; attributes: RealmInfo } | undefined
        > => {
          let realm = realmInstances[i];
          if (!realm) {
            return undefined;
          }
          try {
            // The detailed variant: this endpoint feeds the host's workspace
            // chooser, which renders each realm's index counts and timestamps.
            let info = await realm.getDetailedRealmInfo();
            return {
              id: realmURL,
              type: 'realm-info',
              attributes: { ...info, hostURLs: hostURLs.get(realm.url) ?? [] },
            };
          } catch (error) {
            log.warn(`Failed to fetch realm info for ${realmURL}: ${error}`);
            return undefined;
          }
        },
      ),
    );
    let data = infoResults.filter(
      (
        entry,
      ): entry is { id: string; type: 'realm-info'; attributes: RealmInfo } =>
        entry !== undefined,
    );

    let headers: Record<string, string> = {
      'content-type': SupportedMimeType.RealmInfo,
    };
    if (publicReadableRealms.size > 0) {
      headers['x-boxel-realms-public-readable'] =
        Array.from(publicReadableRealms).join(',');
    }

    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ data }, null, 2), { headers }),
    );
  };
}

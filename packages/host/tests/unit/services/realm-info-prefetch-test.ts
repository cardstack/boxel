import { setupTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { TrackedObject } from 'tracked-built-ins';

import type { RealmInfo } from '@cardstack/runtime-common';

import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';

const LEAN_REALM = 'http://realm-info-prefetch.test/lean/';
const BATCHED_REALM = 'http://realm-info-prefetch.test/batched/';

module('Unit | Service | realm | realm info prefetch', function (hooks) {
  setupTest(hooks);

  let realm: RealmService;
  let requested: string[][];

  hooks.beforeEach(function () {
    // Realm resources made here don't start refreshing their tokens against a
    // realm server.
    (globalThis as any).__boxelRenderContext = true;
    requested = [];
    // The batch as a signed-in app has it. The real service would ask a realm
    // server for its catalogs as it starts.
    let realmServer: Pick<RealmServerService, 'hasClient' | 'fetchRealmInfos'> =
      {
        hasClient: true,
        async fetchRealmInfos(realmUrls: string[]) {
          requested.push(realmUrls);
          return {
            data: realmUrls.map((url) => ({
              id: url,
              type: 'realm-info' as const,
              attributes: {
                name: 'Batched',
                hostURLs: [
                  { url: 'https://lean.boxel.site/', isCanonical: true },
                ],
              } as unknown as RealmInfo,
            })),
            publicReadableRealms: new Set<string>(),
          };
        },
      };
    this.owner.register('service:realm-server', realmServer, {
      instantiate: false,
    });
    realm = this.owner.lookup('service:realm') as RealmService;
  });

  hooks.afterEach(function () {
    delete (globalThis as any).__boxelRenderContext;
  });

  function loadInfo(url: string, info: Partial<RealmInfo>) {
    let resource = realm.getOrCreateRealmResource(url, undefined, {
      exact: true,
    });
    resource.info = new TrackedObject({
      name: 'Loaded',
      ...info,
    }) as unknown as typeof resource.info;
  }

  test('the batch fetches again a realm whose info came from its lean _info, and leaves a batched one', async function (assert) {
    // Loaded before sign-in, from the realm's own `_info`: no host URLs.
    loadInfo(LEAN_REALM, {});
    // Loaded from the batch, which always lists host URLs.
    loadInfo(BATCHED_REALM, { hostURLs: [] });

    await realm.prefetchRealmInfos([LEAN_REALM, BATCHED_REALM]);

    assert.deepEqual(requested, [[LEAN_REALM]]);
    assert.deepEqual(realm.info(LEAN_REALM).hostURLs, [
      { url: 'https://lean.boxel.site/', isCanonical: true },
    ]);
    assert.strictEqual(
      realm.info(LEAN_REALM).name,
      'Loaded',
      'what the app had already loaded stays',
    );
    assert.deepEqual(realm.info(BATCHED_REALM).hostURLs, []);
  });
});

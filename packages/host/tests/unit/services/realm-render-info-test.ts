import { setupTest } from 'ember-qunit';
import { module, test } from 'qunit';
import { TrackedObject } from 'tracked-built-ins';

import type { RealmInfo } from '@cardstack/runtime-common';

import type NetworkService from '@cardstack/host/services/network';
import type RealmService from '@cardstack/host/services/realm';

const REALM = 'http://realm-render-info.test/harbor/';
const NESTED = `${REALM}pier/`;

module('Unit | Service | realm | realm info in a render', function (hooks) {
  setupTest(hooks);

  let realm: RealmService;
  let infoRequests: string[];

  hooks.beforeEach(function () {
    (globalThis as any).__boxelRenderContext = true;
    (globalThis as any).__boxelJobId = '1.1';
    infoRequests = [];
    let network = this.owner.lookup('service:network') as NetworkService;
    network.mount(
      async (request: Request) => {
        if (!request.url.startsWith(REALM)) {
          return null;
        }
        infoRequests.push(request.url);
        return new Response(
          JSON.stringify({
            data: {
              id: REALM,
              type: 'realm-info',
              attributes: { name: 'From the server' },
            },
          }),
        );
      },
      { prepend: true },
    );
    realm = this.owner.lookup('service:realm') as RealmService;
    let resource = realm.getOrCreateRealmResource(REALM, undefined, {
      exact: true,
    });
    resource.info = new TrackedObject({
      name: 'From an earlier scope',
      createdAt: '2026-01-01T00:00:00Z',
    }) as unknown as typeof resource.info;
  });

  hooks.afterEach(function () {
    delete (globalThis as any).__boxelRenderContext;
    delete (globalThis as any).__boxelJobId;
  });

  const handed = {
    info: { name: 'From the pass' } as RealmInfo,
    isPublic: true,
  };

  test('a render takes the info its visit was handed, with no request', async function (assert) {
    await realm.ensureRealmMetaForRender(REALM, handed);
    // A linked card in the same realm.
    await realm.ensureRealmMetaForRender(REALM);

    assert.strictEqual(realm.info(REALM).name, 'From the pass');
    assert.true(realm.isPublic(REALM));
    assert.strictEqual(
      realm.info(REALM).createdAt,
      '2026-01-01T00:00:00Z',
      'what the handed info leaves out stays',
    );
    assert.deepEqual(infoRequests, []);
  });

  test('a tab that holds no info for the realm takes the info its visit was handed', async function (assert) {
    realm.getOrCreateRealmResource(REALM, undefined, { exact: true }).info =
      undefined;

    await realm.ensureRealmMetaForRender(REALM, handed);

    assert.strictEqual(realm.info(REALM).name, 'From the pass');
    assert.true(realm.isPublic(REALM));
    assert.deepEqual(infoRequests, []);
  });

  test('a render handed no info reads it from the server', async function (assert) {
    await realm.ensureRealmMetaForRender(REALM);

    assert.strictEqual(realm.info(REALM).name, 'From the server');
    assert.deepEqual(infoRequests, [`${REALM}_info`]);
  });

  test('the info of a realm the tab doesn’t know isn’t given to the realm that contains it', async function (assert) {
    await realm.ensureRealmMetaForRender(NESTED, handed);

    assert.strictEqual(realm.info(REALM).name, 'From the server');
    assert.deepEqual(infoRequests, [`${REALM}_info`]);
  });
});

import { settled } from '@ember/test-helpers';

import { setupTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { TrackedObject } from 'tracked-built-ins';

import type { RealmHostURL, RealmInfo } from '@cardstack/runtime-common';

import type HostURLService from '@cardstack/host/services/host-url-service';
import type MessageService from '@cardstack/host/services/message-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';

import type { RealmEventContent } from '@cardstack/base/matrix-event';

const REALM = 'http://realm-host-urls-event.test/shop/';
const OTHER_REALM = 'http://realm-host-urls-event.test/other/';
const SPACE_URL = 'https://mango.boxel.space/shop/';
const SITE_URL = 'https://shop.boxel.site/';

module('Unit | Service | realm | host_urls event', function (hooks) {
  setupTest(hooks);

  let realm: RealmService;
  // The realm's host URLs as the realm server has them.
  let serverHostURLs: RealmHostURL[];
  let requested: string[][];
  // Each read of the realm infos waits for the next promise here, when there
  // is one, so a test can finish reads in any order.
  let holds: Promise<void>[];
  let failReads: boolean;
  // The realms the host URL manager's list was read for.
  let listed: string[];
  let listeners: Map<string, (event: RealmEventContent) => void>;

  hooks.beforeEach(function () {
    // Realm resources made here don't start refreshing their tokens against a
    // realm server.
    (globalThis as any).__boxelRenderContext = true;
    serverHostURLs = [];
    requested = [];
    holds = [];
    failReads = false;
    listed = [];
    listeners = new Map();
    let realmServer: Pick<
      RealmServerService,
      'hasClient' | 'fetchRealmInfos' | 'listHostURLs'
    > = {
      hasClient: true,
      async fetchRealmInfos(realmUrls: string[]) {
        requested.push(realmUrls);
        // What the server has when the read starts.
        let hostURLs = serverHostURLs.map((hostURL) => ({ ...hostURL }));
        let hold = holds.shift();
        if (hold) {
          await hold;
        }
        if (failReads) {
          throw new Error('the read failed');
        }
        return {
          data: realmUrls.map((url) => ({
            id: url,
            type: 'realm-info' as const,
            attributes: {
              name: 'From the server',
              hostURLs,
            } as unknown as RealmInfo,
          })),
          publicReadableRealms: new Set<string>(),
        };
      },
      async listHostURLs(realmURL: string) {
        listed.push(realmURL);
        return { hostURLs: [] };
      },
    };
    this.owner.register('service:realm-server', realmServer, {
      instantiate: false,
    });
    // The realm's events, as a subscribed realm hears them.
    let messageService: Pick<MessageService, 'subscribe'> = {
      subscribe(realmURL: string, cb: (event: RealmEventContent) => void) {
        listeners.set(realmURL, cb);
        return () => listeners.delete(realmURL);
      },
    };
    this.owner.register('service:message-service', messageService, {
      instantiate: false,
    });
    realm = this.owner.lookup('service:realm') as RealmService;
  });

  hooks.afterEach(function () {
    delete (globalThis as any).__boxelRenderContext;
  });

  async function openRealm(url: string, info: Partial<RealmInfo>) {
    let resource = realm.getOrCreateRealmResource(url, undefined, {
      exact: true,
    });
    resource.info = new TrackedObject({
      name: 'Loaded',
      ...info,
    }) as unknown as typeof resource.info;
    await resource.subscribe();
  }

  function sendHostURLsEvent(url: string) {
    listeners.get(url)!({ eventName: 'host_urls', realmURL: url });
  }

  async function hearHostURLsEvent(url: string) {
    sendHostURLsEvent(url);
    await settled();
  }

  test('an open realm shows a mount, a new canonical host URL and an unmount without a reload', async function (assert) {
    await openRealm(REALM, { hostURLs: [] });
    await openRealm(OTHER_REALM, { hostURLs: [] });

    serverHostURLs = [{ url: SPACE_URL, isCanonical: true }];
    await hearHostURLsEvent(REALM);
    assert.deepEqual(
      realm.info(REALM).hostURLs,
      [{ url: SPACE_URL, isCanonical: true }],
      'a mount shows',
    );
    assert.deepEqual(requested, [[REALM]], 'only that realm is read again');

    serverHostURLs = [
      { url: SPACE_URL, isCanonical: false },
      { url: SITE_URL, isCanonical: true },
    ];
    await hearHostURLsEvent(REALM);
    assert.deepEqual(
      realm.info(REALM).hostURLs,
      [
        { url: SPACE_URL, isCanonical: false },
        { url: SITE_URL, isCanonical: true },
      ],
      'a new canonical host URL shows',
    );

    serverHostURLs = [{ url: SITE_URL, isCanonical: true }];
    await hearHostURLsEvent(REALM);
    assert.deepEqual(
      realm.info(REALM).hostURLs,
      [{ url: SITE_URL, isCanonical: true }],
      'an unmount shows',
    );

    assert.strictEqual(
      realm.info(REALM).name,
      'Loaded',
      'the rest of the info stays as the app has it',
    );
    assert.deepEqual(
      realm.info(OTHER_REALM).hostURLs,
      [],
      'another realm is left alone',
    );
  });

  test('when two reads finish out of order, the newer list stays', async function (assert) {
    await openRealm(REALM, { hostURLs: [] });
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    holds = [
      new Promise((resolve) => (releaseFirst = resolve)),
      new Promise((resolve) => (releaseSecond = resolve)),
    ];

    serverHostURLs = [{ url: SPACE_URL, isCanonical: true }];
    sendHostURLsEvent(REALM);
    serverHostURLs = [{ url: SITE_URL, isCanonical: true }];
    sendHostURLsEvent(REALM);

    // The newer read finishes first, and the older one after it.
    releaseSecond();
    releaseFirst();
    await settled();
    assert.deepEqual(
      realm.info(REALM).hostURLs,
      [{ url: SITE_URL, isCanonical: true }],
      'the older read, finishing last, does not replace the newer list',
    );
  });

  test('a failed read leaves the host URLs the realm had', async function (assert) {
    await openRealm(REALM, {
      hostURLs: [{ url: SPACE_URL, isCanonical: true }],
    });

    serverHostURLs = [];
    failReads = true;
    await hearHostURLsEvent(REALM);

    assert.deepEqual(realm.info(REALM).hostURLs, [
      { url: SPACE_URL, isCanonical: true },
    ]);
  });

  test("the host URL manager's list is read again only for a realm it has read", async function (assert) {
    await openRealm(REALM, { hostURLs: [] });
    await openRealm(OTHER_REALM, { hostURLs: [] });
    let hostURLService = this.owner.lookup(
      'service:host-url-service',
    ) as HostURLService;
    hostURLService.load(REALM);
    await settled();
    assert.deepEqual(listed, [REALM], 'the manager read its list');

    await hearHostURLsEvent(REALM);
    await hearHostURLsEvent(OTHER_REALM);

    assert.deepEqual(
      listed,
      [REALM, REALM],
      'the list it read is read again, and no other realm is read',
    );
  });
});

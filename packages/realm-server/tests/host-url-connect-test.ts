import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import type { Realm } from '@cardstack/runtime-common';
import {
  DEFAULT_PERMISSIONS,
  param,
  query,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import {
  realmConfigCardJSON,
  realmSecretSeed,
  setupPermissionedRealmCached,
  testRealmURL,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

// The Connect switch on a host URL (`lib/boxel-connect.ts`), and the
// `/_connect-status` a site's pages ask. The test realm server's Space domain
// is `localhost`, so a Boxel Space host URL is
// `http://<owner>.localhost/<realm name>/`. The custom domain is a whole
// origin.
const OWNER = '@mango:localhost';
const WRITER = '@kiwi:localhost';
const READER = '@fig:localhost';
const REALM_URL = new URL('test/', testRealmURL).href;
const SPACE_URL = 'http://mango.localhost/test/';
const CUSTOM_DOMAIN = 'shop.example.test';
const SITE_URL = `http://${CUSTOM_DOMAIN}/`;

const HOME_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template><h1><@fields.headline /></h1></template>
    };
  }
`;

function setupConnectRealm(
  hooks: NestedHooks,
  connectEnabled: boolean,
): {
  request: () => SuperTest<Test>;
  dbAdapter: () => PgAdapter;
} {
  let testRealm: Realm;
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;
  let previousOverrides: string | undefined;

  // The server reads the custom domains it allows when it starts.
  hooks.before(function () {
    previousOverrides = process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES;
    process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES = JSON.stringify({
      [REALM_URL]: CUSTOM_DOMAIN,
    });
  });

  hooks.after(function () {
    if (previousOverrides === undefined) {
      delete process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES;
    } else {
      process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES = previousOverrides;
    }
  });

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM_URL),
    permissions: {
      '*': ['read'],
      [OWNER]: DEFAULT_PERMISSIONS,
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
    },
    fileSystem: {
      'realm.json': realmConfigCardJSON({ name: 'Test' }),
      'home.gts': HOME_MODULE,
      'index.json': JSON.stringify({
        data: {
          type: 'card',
          attributes: { headline: 'Welcome' },
          meta: { adoptsFrom: { module: './home', name: 'Home' } },
        },
      }),
    },
    connectEnabled,
    onRealmSetup(args) {
      testRealm = args.testRealm;
      request = args.request;
      dbAdapter = args.dbAdapter;
    },
  });

  hooks.beforeEach(async function () {
    await query(dbAdapter, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(testRealm.url),
      `, 'source', 'test-realm', 'mango') ON CONFLICT (url) DO UPDATE SET url = EXCLUDED.url`,
    ]);
  });

  return { request: () => request, dbAdapter: () => dbAdapter };
}

function auth(user: string) {
  return `Bearer ${createRealmServerJWT(
    { user, sessionRoom: 'session-room-test' },
    realmSecretSeed,
  )}`;
}

module(basename(import.meta.filename), function () {
  module('with Boxel Connect on', function (hooks) {
    let { request, dbAdapter } = setupConnectRealm(hooks, true);

    function mount(url: string) {
      return request()
        .post('/_host-urls')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(OWNER))
        .send(
          JSON.stringify({
            data: {
              type: 'host-url',
              attributes: { realmURL: REALM_URL, url },
            },
          }),
        );
    }

    function update(
      id: string,
      attributes: Record<string, unknown>,
      user = OWNER,
    ) {
      return request()
        .patch(`/_host-urls/${id}`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(user))
        .send(JSON.stringify({ data: { type: 'host-url', id, attributes } }));
    }

    function list() {
      return request()
        .get(`/_host-urls?realm=${encodeURIComponent(REALM_URL)}`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(OWNER));
    }

    async function status(site: string) {
      let response = await request()
        .get(`/_connect-status?site=${encodeURIComponent(site)}`)
        .set('Accept', 'application/json');
      return response;
    }

    test('an administrator turns Connect on for the canonical whole-origin host URL, and off again', async function (assert) {
      let mounted = await mount(SITE_URL);
      assert.strictEqual(mounted.status, 201, 'mounts the custom domain');
      assert.false(mounted.body.data.attributes.connect, 'Connect starts off');
      let id = mounted.body.data.id;

      assert.deepEqual(
        (await status(SITE_URL.replace(/\/$/, ''))).body,
        { available: false },
        'Connect is not available before the switch is on',
      );

      let on = await update(id, { connect: true }, WRITER);
      assert.strictEqual(on.status, 200, 'HTTP 200 status');
      assert.true(on.body.data.attributes.connect, 'the switch is on');
      assert.true(on.body.data.attributes.isCanonical);

      let listed = await list();
      assert.deepEqual(
        listed.body.data.map(
          (hostURL: { attributes: { url: string; connect: boolean } }) => [
            hostURL.attributes.url,
            hostURL.attributes.connect,
          ],
        ),
        [[SITE_URL, true]],
        'the list reports the switch',
      );

      let available = await status(`http://${CUSTOM_DOMAIN}`);
      assert.strictEqual(available.status, 200);
      assert.strictEqual(available.headers['cache-control'], 'no-store');
      assert.deepEqual(
        available.body,
        { available: true, realm: REALM_URL },
        'Connect is available on the site, for the realm',
      );

      let off = await update(id, { connect: false });
      assert.strictEqual(off.status, 200, 'HTTP 200 status');
      assert.false(off.body.data.attributes.connect, 'the switch is off');
      assert.deepEqual(
        (await status(`http://${CUSTOM_DOMAIN}`)).body,
        { available: false },
        'Connect is no longer available',
      );
    });

    test('refuses Connect on a host URL that is not canonical, and moving the canonical mark away turns it off', async function (assert) {
      let space = (await mount(SPACE_URL)).body.data;
      let site = (await mount(SITE_URL)).body.data;
      assert.false(site.attributes.isCanonical, 'the site is not canonical');

      let refused = await update(site.id, { connect: true });
      assert.strictEqual(refused.status, 422, 'HTTP 422 status');
      assert.ok(
        refused.body.errors[0].includes('canonical'),
        'the refusal names the canonical host URL',
      );

      let both = await update(site.id, { isCanonical: true, connect: true });
      assert.strictEqual(
        both.status,
        200,
        'marks it canonical and turns it on',
      );
      assert.true(both.body.data.attributes.isCanonical);
      assert.true(both.body.data.attributes.connect);

      let back = await update(space.id, { isCanonical: true });
      assert.strictEqual(back.status, 200, 'marks the Space URL canonical');
      let listed = await list();
      let siteNow = listed.body.data.find(
        (hostURL: { id: string }) => hostURL.id === site.id,
      );
      assert.false(siteNow.attributes.connect, 'the site’s switch went off');
      assert.deepEqual(
        (await status(SITE_URL)).body,
        { available: false },
        'Connect is no longer available on the site',
      );
    });

    test('refuses Connect on a Boxel Space host URL', async function (assert) {
      let space = (await mount(SPACE_URL)).body.data;
      assert.true(space.attributes.isCanonical, 'the Space URL is canonical');
      let refused = await update(space.id, { connect: true });
      assert.strictEqual(refused.status, 422, 'HTTP 422 status');
      assert.ok(
        refused.body.errors[0].includes('whole site'),
        'the refusal says it must be a whole site',
      );
      assert.deepEqual(
        (await status('http://mango.localhost')).body,
        { available: false },
        'Connect is not available on the Space’s origin',
      );
    });

    test('only an administrator of the realm may turn Connect on', async function (assert) {
      let site = (await mount(SITE_URL)).body.data;
      let refused = await update(site.id, { connect: true }, READER);
      assert.strictEqual(refused.status, 403, 'HTTP 403 status');
      let listed = await list();
      assert.false(listed.body.data[0].attributes.connect, 'the switch is off');
    });

    test('refuses a body with neither attribute, or a connect that is not a boolean', async function (assert) {
      let site = (await mount(SITE_URL)).body.data;
      assert.strictEqual((await update(site.id, {})).status, 400);
      assert.strictEqual(
        (await update(site.id, { connect: 'yes' })).status,
        400,
      );
    });

    test('unmounting a host URL with Connect on ends its Connect status', async function (assert) {
      let site = (await mount(SITE_URL)).body.data;
      assert.strictEqual(
        (await update(site.id, { connect: true })).status,
        200,
      );
      let removed = await request()
        .delete(`/_host-urls/${site.id}`)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(removed.status, 204, 'HTTP 204 status');
      assert.deepEqual((await status(SITE_URL)).body, { available: false });
    });

    test('an archived realm’s site reports Connect as unavailable', async function (assert) {
      let site = (await mount(SITE_URL)).body.data;
      await update(site.id, { connect: true });
      assert.deepEqual(
        (await status(SITE_URL)).body,
        { available: true, realm: REALM_URL },
        'available before the realm is archived',
      );

      await query(dbAdapter(), [
        'INSERT INTO realm_metadata (url, archived_at) VALUES (',
        param(REALM_URL),
        ', NOW()) ON CONFLICT (url) DO UPDATE SET archived_at = EXCLUDED.archived_at',
      ]);
      assert.deepEqual(
        (await status(SITE_URL)).body,
        { available: false },
        'nothing is served from an archived realm, so Connect is not offered',
      );
    });

    test('the status answers available only for the site’s own origin and protocol', async function (assert) {
      let site = (await mount(SITE_URL)).body.data;
      await update(site.id, { connect: true });

      assert.deepEqual(
        (await status(`${SITE_URL}some/page?x=1`)).body,
        { available: true, realm: REALM_URL },
        'a page URL on the site names its origin',
      );
      assert.deepEqual(
        (await status(`https://${CUSTOM_DOMAIN}`)).body,
        { available: false },
        'another protocol is not the site',
      );
      assert.deepEqual(
        (await status('http://elsewhere.example.test')).body,
        { available: false },
        'an unknown site',
      );
      let bad = await request().get('/_connect-status?site=not-a-url');
      assert.strictEqual(bad.status, 400, 'a site that is not a URL');
      let missing = await request().get('/_connect-status');
      assert.strictEqual(missing.status, 400, 'no site');
    });
  });

  module('with Boxel Connect off', function (hooks) {
    let { request, dbAdapter } = setupConnectRealm(hooks, false);

    test('the switch can’t be turned on, and no site reports Connect as available', async function (assert) {
      let site = (
        await request()
          .post('/_host-urls')
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Content-Type', 'application/json')
          .set('Authorization', auth(OWNER))
          .send(
            JSON.stringify({
              data: {
                type: 'host-url',
                attributes: { realmURL: REALM_URL, url: SITE_URL },
              },
            }),
          )
      ).body.data;
      assert.true(site.attributes.isCanonical);

      let refused = await request()
        .patch(`/_host-urls/${site.id}`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(OWNER))
        .send(
          JSON.stringify({
            data: {
              type: 'host-url',
              id: site.id,
              attributes: { connect: true },
            },
          }),
        );
      assert.strictEqual(refused.status, 422, 'HTTP 422 status');

      // A switch left on from when the flag was on.
      await query(dbAdapter(), [
        `UPDATE realm_host_urls SET connect_enabled = true WHERE id =`,
        param(site.id),
      ]);
      let status = await request().get(
        `/_connect-status?site=${encodeURIComponent(SITE_URL)}`,
      );
      assert.strictEqual(status.status, 200);
      assert.deepEqual(status.body, { available: false });
    });
  });
});

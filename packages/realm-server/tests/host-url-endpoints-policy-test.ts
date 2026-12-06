import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import {
  DEFAULT_PERMISSIONS,
  param,
  query,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import {
  realmConfigCardJSON,
  setupPermissionedRealmCached,
  testRealmURL,
} from './helpers/index.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './helpers/oauth-provider.ts';
import { boxelApiToken } from './helpers/workspace-list.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { oauthIssuer } from '../lib/oauth-provider/registry.ts';

// A policy grant lets a user write to a realm, but doesn't make them one of
// its administrators, so it never admits a host URL change (ADR 033 §1.6),
// whatever token they call with. The other host URL endpoint tests are in
// `host-url-endpoints-test.ts`; this module is apart because it uses the
// catalog test subset's `RealmPolicy`.

const OWNER = '@mango:localhost';
// A user with no permission row on the realm: what they may do there, only
// its policy grants.
const GRANTEE = '@lime:localhost';
const REALM_URL = new URL('policy-hosted/', testRealmURL).href;
const BOXEL_API = oauthIssuer(new URL(testRealmURL).origin);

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

function home(headline: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { headline },
      meta: { adoptsFrom: { module: './home', name: 'Home' } },
    },
  });
}

module(basename(import.meta.filename), function (hooks) {
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM_URL),
    permissions: {
      '*': ['read'],
      [OWNER]: DEFAULT_PERMISSIONS,
    },
    fileSystem: {
      'realm.json': realmConfigCardJSON({
        name: 'Policy hosted',
        policy: `${REALM_URL}policies/site`,
      }),
      'home.gts': HOME_MODULE,
      'index.json': home('Welcome'),
      // Anyone may change the home card.
      'policies/site.json': JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            rules: [
              {
                targetType: { module: `${REALM_URL}home`, name: 'Home' },
                grants: [{ operation: 'read' }, { operation: 'update' }],
              },
            ],
          },
          meta: {
            adoptsFrom: {
              module: rri('@cardstack/catalog/realm-policy/realm-policy'),
              name: 'RealmPolicy',
            },
          },
        },
      }),
    },
    oauthProvider: testOAuthProviderConfig(),
    secureOriginURL: testOAuthSecureOriginURL,
    onRealmSetup(args) {
      request = args.request;
      dbAdapter = args.dbAdapter;
    },
  });

  // The host URL endpoints find a realm through the registry, which the
  // realm's setup doesn't write to.
  hooks.beforeEach(async function () {
    await query(dbAdapter, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM_URL),
      `, 'source', 'policy-hosted', 'mango') ON CONFLICT (url) DO NOTHING`,
    ]);
  });

  test('an OAuth token of a user whose only write is a policy grant is refused', async function (assert) {
    let authorization = `Bearer ${await boxelApiToken(
      dbAdapter,
      GRANTEE,
      BOXEL_API,
    )}`;

    let edited = await request
      .patch(`${new URL(REALM_URL).pathname}index`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', authorization)
      .send(home('Changed by policy'));
    assert.strictEqual(
      edited.status,
      200,
      'the policy grant lets the token’s user change the home card',
    );

    let listed = await request
      .get(`/_host-urls?realm=${encodeURIComponent(REALM_URL)}`)
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Authorization', authorization);
    let mounted = await request
      .post('/_host-urls')
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Content-Type', 'application/json')
      .set('Authorization', authorization)
      .send(
        JSON.stringify({
          data: {
            type: 'host-url',
            attributes: {
              realmURL: REALM_URL,
              url: 'http://mango.localhost/policy-hosted/',
            },
          },
        }),
      );
    for (let [what, response] of Object.entries({ listed, mounted })) {
      assert.strictEqual(response.status, 403, `${what}: HTTP 403`);
      assert.strictEqual(
        response.headers['www-authenticate'],
        undefined,
        `${what}: the route map admitted the token, and the handler refused its user`,
      );
    }
  });
});

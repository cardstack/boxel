import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type { User } from '@cardstack/runtime-common';
import { query, insert, asExpressions } from '@cardstack/runtime-common';
import {
  setupDB,
  setupSimpleRealmServerTemplate,
  startSimpleRealmServer,
  insertUser,
  closeServer,
} from './helpers/index.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { realmSecretSeed } from './helpers/index.ts';
import type { SuperTest, Test } from 'supertest';
import supertest from 'supertest';
import type { RealmHttpServer as Server } from '../server.ts';

module(basename(import.meta.filename), function () {
  module('boxel domain availability endpoint', function (hooks) {
    let testRealmServer: Server;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;
    let user: User;
    let boxelSiteDomain = 'boxel.site';
    let defaultToken: RealmServerTokenClaim;

    async function stop() {
      await closeServer(testRealmServer);
    }

    let templateDatabase = setupSimpleRealmServerTemplate(hooks);

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        testRealmServer = await startSimpleRealmServer({
          dbAdapter,
          publisher,
          runner,
          domainsForPublishedRealms: { boxelSite: boxelSiteDomain },
        });
        request = supertest(testRealmServer);

        user = await insertUser(
          dbAdapter,
          'matrix-user-id',
          'test-user',
          'test-user@example.com',
        );
        defaultToken = {
          user: 'matrix-user-id',
          sessionRoom: 'test-session',
        };
      },
      afterEach: stop,
    });

    async function makeCheckBoxelDomainRequest(
      token: RealmServerTokenClaim | null,
      subdomain?: string,
    ) {
      let requestBuilder = request
        .get('/_check-boxel-domain-availability')
        .set('Accept', 'application/json');

      if (token) {
        const jwt = createRealmServerJWT(token, realmSecretSeed);
        requestBuilder = requestBuilder.set('Authorization', `Bearer ${jwt}`);
      }

      if (subdomain !== undefined) {
        requestBuilder = requestBuilder.query({ subdomain });
      }

      return await requestBuilder;
    }

    test('should return 422 when subdomain is missing', async function (assert) {
      const response = await makeCheckBoxelDomainRequest(defaultToken);

      assert.strictEqual(
        response.status,
        422,
        'Should return 422 for missing subdomain',
      );
      assert.ok(
        response.text.includes('subdomain query parameter is required'),
        'Should have error message about missing subdomain',
      );
    });

    test('should return 200 with error for invalid subdomains', async function (assert) {
      const invalidSubdomains = [
        'api',
        'admin',
        'test',
        'api-v2',
        'v1',
        '123',
        'my-api',
        'test-admin',
        'app-test',
        '',
        'a',
        'a'.repeat(64),
        'test@domain',
        'test.domain',
        '-test',
        'test-',
        'MyApp',
        'TEST',
        // Punycode/homoglyph attack protection
        'xn--test',
        'xn--example-123',
        'tëst', // non-ASCII character
        'test™', // trademark symbol
        'tеst', // Cyrillic 'e' (homoglyph)
      ];

      for (const subdomain of invalidSubdomains) {
        const response = await makeCheckBoxelDomainRequest(
          defaultToken,
          subdomain,
        );

        assert.strictEqual(
          response.status,
          200,
          `Should return 200 for invalid subdomain: ${subdomain}`,
        );

        const responseBody = response.body;
        assert.false(
          responseBody.available,
          `Should be unavailable for subdomain: ${subdomain}`,
        );
        assert.ok(
          responseBody.error,
          `Should have error message for subdomain: ${subdomain}`,
        );
      }
    });

    test('should return 200 with available=true for valid unclaimed subdomains', async function (assert) {
      const validSubdomains = ['mike', 'my-company'];

      for (const subdomain of validSubdomains) {
        const response = await makeCheckBoxelDomainRequest(
          defaultToken,
          subdomain,
        );

        assert.strictEqual(
          response.status,
          200,
          `Should return 200 for valid subdomain: ${subdomain}`,
        );

        const responseBody = response.body;
        assert.ok(
          responseBody,
          `Should have response body for subdomain: ${subdomain}`,
        );
        assert.true(
          responseBody.available,
          `Should be available for subdomain: ${subdomain}`,
        );
        assert.strictEqual(
          responseBody.error,
          undefined,
          `Should not have error for valid subdomain: ${subdomain}`,
        );
        assert.ok(
          responseBody.hostname,
          `Should have hostname for subdomain: ${subdomain}`,
        );
        assert.ok(
          responseBody.hostname.includes(subdomain),
          `Hostname should contain subdomain: ${subdomain}`,
        );
      }
    });

    test('should return 200 with available=false for claimed subdomains', async function (assert) {
      const subdomain = 'claimed-site';
      const hostname = `${subdomain}.${boxelSiteDomain}`;
      const otherUser = await insertUser(
        dbAdapter,
        'other-matrix-user-id',
        'other-user',
        'other-user@example.com',
      );

      let { valueExpressions, nameExpressions: nameExpressions } =
        asExpressions({
          user_id: otherUser.id,
          source_realm_url: `https://${boxelSiteDomain}/test-realm`,
          hostname: hostname,
          claimed_at: Math.floor(Date.now() / 1000),
        });
      await query(
        dbAdapter,
        insert('claimed_domains_for_sites', nameExpressions, valueExpressions),
      );

      const response = await makeCheckBoxelDomainRequest(
        defaultToken,
        subdomain,
      );

      assert.strictEqual(
        response.status,
        200,
        'Should return 200 for claimed subdomain',
      );

      const responseBody = response.body;
      assert.ok(responseBody, 'Should have response body');
      assert.false(
        responseBody.available,
        'Should be unavailable for claimed subdomain',
      );
      assert.strictEqual(
        responseBody.error,
        undefined,
        'Should not have error for claimed subdomain',
      );
      assert.strictEqual(
        responseBody.reason,
        undefined,
        "Should not name another user's workspace",
      );
      assert.strictEqual(
        responseBody.hostname,
        hostname,
        'Should return correct hostname',
      );
    });

    test("should name the caller's own workspace that holds the subdomain", async function (assert) {
      const subdomain = 'shared-site';
      const hostname = `${subdomain}.${boxelSiteDomain}`;
      await query(dbAdapter, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES ('https://test-realm.com/first/', 'source', 'test/first', 'test-user')`,
      ]);

      let { valueExpressions, nameExpressions } = asExpressions({
        user_id: user.id,
        source_realm_url: 'https://test-realm.com/first/',
        hostname,
        claimed_at: Math.floor(Date.now() / 1000),
      });
      await query(
        dbAdapter,
        insert('claimed_domains_for_sites', nameExpressions, valueExpressions),
      );

      const response = await makeCheckBoxelDomainRequest(
        defaultToken,
        subdomain,
      );
      assert.strictEqual(response.status, 200);
      assert.false(response.body.available, 'Should be unavailable');
      assert.strictEqual(
        response.body.error,
        undefined,
        'Should not say the name can never be claimed',
      );
      assert.strictEqual(
        response.body.reason,
        `Your workspace https://test-realm.com/first/ holds ${hostname}. Unmount it or unclaim the site name there before you claim it for another workspace.`,
        'Should name the workspace that holds it',
      );
    });

    test("should not name a workspace for the caller's claim that no registry row matches", async function (assert) {
      const subdomain = 'orphaned-site';

      let { valueExpressions, nameExpressions } = asExpressions({
        user_id: user.id,
        source_realm_url: 'https://deleted-realm.com/',
        hostname: `${subdomain}.${boxelSiteDomain}`,
        claimed_at: Math.floor(Date.now() / 1000),
      });
      await query(
        dbAdapter,
        insert('claimed_domains_for_sites', nameExpressions, valueExpressions),
      );

      const response = await makeCheckBoxelDomainRequest(
        defaultToken,
        subdomain,
      );
      assert.false(response.body.available, 'Should be unavailable');
      assert.strictEqual(
        response.body.reason,
        undefined,
        'Should not send the caller to a workspace that is gone',
      );
    });

    test('should return available=true for removed/unclaimed subdomains', async function (assert) {
      const subdomain = 'removed-site';
      const hostname = `${subdomain}.${boxelSiteDomain}`;

      // Insert a claimed domain that has been removed
      let { valueExpressions, nameExpressions } = asExpressions({
        user_id: user.id,
        source_realm_url: `https://${boxelSiteDomain}/test-realm`,
        hostname: hostname,
        claimed_at: Math.floor(Date.now() / 1000) - 86400, // claimed yesterday
        removed_at: Math.floor(Date.now() / 1000), // removed now
      });
      await query(
        dbAdapter,
        insert('claimed_domains_for_sites', nameExpressions, valueExpressions),
      );

      const response = await makeCheckBoxelDomainRequest(
        defaultToken,
        subdomain,
      );

      assert.strictEqual(
        response.status,
        200,
        'Should return 200 for removed subdomain',
      );

      const responseBody = response.body;
      assert.ok(responseBody, 'Should have response body');
      assert.true(
        responseBody.available,
        'Should be available for removed subdomain',
      );
      assert.strictEqual(
        responseBody.error,
        undefined,
        'Should not have error for removed subdomain',
      );
      assert.ok(
        responseBody.hostname.includes(subdomain),
        'Should return hostname with subdomain',
      );
    });
  });
});

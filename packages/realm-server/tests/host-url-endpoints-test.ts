import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
import { v4 as uuidv4 } from 'uuid';
import type { SuperTest, Test } from 'supertest';
import type { Realm, RealmAdapter } from '@cardstack/runtime-common';
import {
  DEFAULT_PERMISSIONS,
  IndexWriter,
  param,
  query,
  SupportedMimeType,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  fetchRealmPermissions,
  insertPermissions,
} from '@cardstack/runtime-common/db-queries/realm-permission-queries';
import type { PgAdapter } from '@cardstack/postgres';
import {
  insertUser,
  realmConfigCardJSON,
  realmSecretSeed,
  setupPermissionedRealmCached,
  testRealmURL,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { upsertPublishedRealmInRegistry } from '../lib/realm-registry-writes.ts';

const {
  ensureDirSync,
  pathExistsSync,
  readdirSync,
  readFileSync,
  readJSONSync,
  removeSync,
  writeFileSync,
} = fsExtra;
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './helpers/oauth-provider.ts';
import { boxelApiToken } from './helpers/workspace-list.ts';
import { oauthIssuer } from '../lib/oauth-provider/registry.ts';

// The test realm server's Space and site domains are both `localhost`, so a
// Boxel Space host URL is `http://<owner>.localhost/<realm name>/` and a site
// name is `http://<name>.localhost/`.
const OWNER = '@mango:localhost';
const WRITER = '@kiwi:localhost';
const READER = '@fig:localhost';
const OTHER = '@lime:localhost';
const REALM_URL = new URL('test/', testRealmURL).href;
const SPACE_URL = 'http://mango.localhost/test/';
const CUSTOM_DOMAIN = 'shop.example.test';
// The Boxel API's resource on the test realm server, which its OAuth tokens
// are bound to.
const BOXEL_API = oauthIssuer(new URL(testRealmURL).origin);

// Who a request is from: a user with a realm-server session, or the holder
// of a Boxel API OAuth token.
type Caller = string | { oauthToken: string };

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

module(basename(import.meta.filename), function () {
  module('host URL endpoints', function (hooks) {
    let testRealm: Realm;
    let testRealmAdapter: RealmAdapter;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;
    let realmId: string;
    let realmsRootPath: string;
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
        'hello.txt': 'hello from the realm',
      },
      oauthProvider: testOAuthProviderConfig(),
      secureOriginURL: testOAuthSecureOriginURL,
      onRealmSetup(args) {
        testRealm = args.testRealm;
        testRealmAdapter = args.testRealmAdapter;
        request = args.request;
        dbAdapter = args.dbAdapter;
        realmsRootPath = join(args.dir.name, 'realm_server_1');
      },
      // Taking over a legacy address waits this long, and a second more, before it
      // deletes the copy.
      hostURLCacheTTLMs: 0,
    });

    hooks.beforeEach(async function () {
      realmId = await register(testRealm.url, 'test-realm');
    });

    // A registry row for a realm URL. Returns the row's id.
    async function register(url: string, diskId: string): Promise<string> {
      let rows = (await query(dbAdapter, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
        param(url),
        `, 'source', `,
        param(diskId),
        `, 'mango') ON CONFLICT (url) DO UPDATE SET url = EXCLUDED.url RETURNING id`,
      ])) as { id: string }[];
      return rows[0].id;
    }

    function auth(caller: Caller) {
      if (typeof caller !== 'string') {
        return `Bearer ${caller.oauthToken}`;
      }
      return `Bearer ${createRealmServerJWT(
        { user: caller, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;
    }

    function mount(url: string, caller: Caller = OWNER, realmURL = REALM_URL) {
      return request
        .post('/_host-urls')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(caller))
        .send(
          JSON.stringify({
            data: { type: 'host-url', attributes: { realmURL, url } },
          }),
        );
    }

    function list(caller: Caller = OWNER) {
      return request
        .get(`/_host-urls?realm=${encodeURIComponent(REALM_URL)}`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(caller));
    }

    function homePageCheck(caller: Caller = OWNER) {
      return request
        .get(
          `/_host-urls/home-page-check?realm=${encodeURIComponent(REALM_URL)}`,
        )
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(caller));
    }

    function setCanonical(id: string, caller: Caller = OWNER) {
      return request
        .patch(`/_host-urls/${id}`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(caller))
        .send(
          JSON.stringify({
            data: { type: 'host-url', id, attributes: { isCanonical: true } },
          }),
        );
    }

    function unmount(id: string, caller: Caller = OWNER) {
      return request
        .delete(`/_host-urls/${id}`)
        .set('Authorization', auth(caller));
    }

    function getOnHost(host: string, path: string) {
      return request
        .get(path)
        .set('Host', host)
        .set('Accept', SupportedMimeType.CardSource);
    }

    async function claimSiteName(
      matrixUserId: string,
      hostname: string,
    ): Promise<void> {
      // The realm's setup already made a row for its owner.
      let [existing] = (await query(dbAdapter, [
        `SELECT id FROM users WHERE matrix_user_id =`,
        param(matrixUserId),
      ])) as { id: string }[];
      let user =
        existing ??
        (await insertUser(
          dbAdapter,
          matrixUserId,
          `cus_${matrixUserId}`,
          `${matrixUserId}@example.com`,
        ));
      await query(dbAdapter, [
        `INSERT INTO claimed_domains_for_sites (user_id, hostname, source_realm_url, claimed_at) VALUES (`,
        param(user.id),
        `,`,
        param(hostname),
        `, 'http://elsewhere.test/realm/',`,
        param(Math.floor(Date.now() / 1000)),
        `)`,
      ]);
    }

    // A copy of the realm published with v1 at `url`, as publishing leaves
    // one: its files under the published directory, a `published` registry
    // row naming the realm as its source, and its permissions.
    async function publishLegacyCopy(url: string): Promise<string> {
      let diskId = uuidv4();
      let copyDir = join(realmsRootPath, '_published', diskId);
      ensureDirSync(copyDir);
      writeFileSync(
        join(copyDir, 'realm.json'),
        realmConfigCardJSON({ name: 'Test', policy: `${url}policy` }),
      );
      writeFileSync(join(copyDir, 'hello.txt'), 'hello from the old copy');
      await upsertPublishedRealmInRegistry(dbAdapter, {
        publishedRealmURL: url,
        publishedRealmId: diskId,
        ownerUsername: 'mango',
        sourceRealmURL: REALM_URL,
        lastPublishedAt: Date.now(),
      });
      await insertPermissions(dbAdapter, new URL(url), {
        '*': ['read'],
        [OWNER]: ['read', 'realm-owner'],
      });
      return copyDir;
    }

    function takeOver(publishedRealmURL: string, caller: Caller = OWNER) {
      return request
        .post('/_host-urls/take-over-legacy-address')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(caller))
        .send(
          JSON.stringify({
            data: {
              type: 'legacy-address-takeover',
              attributes: { realmURL: REALM_URL, publishedRealmURL },
            },
          }),
        );
    }

    async function isPublished(url: string): Promise<boolean> {
      let rows = await query(dbAdapter, [
        `SELECT 1 FROM realm_registry WHERE kind = 'published' AND url =`,
        param(url),
      ]);
      return rows.length > 0;
    }

    // The workspaces that keep the files of copies whose address was taken
    // over.
    async function keptWorkspaces(): Promise<string[]> {
      let rows = (await query(dbAdapter, [
        `SELECT url FROM realm_registry WHERE kind = 'source' AND url LIKE '%legacy-published-site%' ORDER BY url`,
      ])) as { url: string }[];
      return rows.map(({ url }) => new URL(url).pathname);
    }

    async function claimOf(hostname: string) {
      let [claim] = (await query(dbAdapter, [
        `SELECT realm_id, removed_at FROM claimed_domains_for_sites WHERE hostname =`,
        param(hostname),
      ])) as { realm_id: string | null; removed_at: number | null }[];
      return claim;
    }

    test('mounts a realm in its owner’s Boxel Space, at once and as canonical', async function (assert) {
      let response = await mount(SPACE_URL);

      assert.strictEqual(response.status, 201, 'HTTP 201 status');
      assert.strictEqual(response.body.data.type, 'host-url');
      assert.deepEqual(response.body.data.attributes, {
        realmURL: REALM_URL,
        url: SPACE_URL,
        kind: 'boxel-space',
        isCanonical: true,
        connect: false,
      });

      let served = await getOnHost('mango.localhost', '/test/hello.txt');
      assert.strictEqual(served.status, 200, 'the host URL serves at once');
      assert.strictEqual(served.text, 'hello from the realm');
    });

    test("lists the Boxel Space URL in the realm owner's Space, for any administrator", async function (assert) {
      for (let user of [OWNER, WRITER]) {
        let response = await list(user);
        assert.strictEqual(response.status, 200, `HTTP 200 status for ${user}`);
        assert.strictEqual(
          response.body.meta?.boxelSpaceURL,
          SPACE_URL,
          `${user} is offered the owner's Space`,
        );
      }
    });

    test('a later host URL is not canonical until it is marked canonical', async function (assert) {
      let first = (await mount(SPACE_URL)).body.data;
      let second = await mount(`http://${CUSTOM_DOMAIN}/`);
      assert.strictEqual(second.status, 201, 'HTTP 201 status');
      assert.strictEqual(second.body.data.attributes.kind, 'custom-domain');
      assert.false(second.body.data.attributes.isCanonical);

      let marked = await setCanonical(second.body.data.id);
      assert.strictEqual(marked.status, 200, 'HTTP 200 status');
      assert.true(marked.body.data.attributes.isCanonical);

      let listed = await list();
      assert.strictEqual(listed.status, 200, 'HTTP 200 status');
      let canonicalById = Object.fromEntries(
        listed.body.data.map(
          (hostURL: { id: string; attributes: { isCanonical: boolean } }) => [
            hostURL.id,
            hostURL.attributes.isCanonical,
          ],
        ),
      );
      assert.deepEqual(canonicalById, {
        [first.id]: false,
        [second.body.data.id]: true,
      });
    });

    test('refuses to unmount the canonical host URL while the realm has others', async function (assert) {
      let first = (await mount(SPACE_URL)).body.data;
      let second = (await mount(`http://${CUSTOM_DOMAIN}/`)).body.data;

      let refused = await unmount(first.id);
      assert.strictEqual(refused.status, 422, 'HTTP 422 status');
      assert.true(refused.body.errors[0].includes('canonical'));

      let removed = await unmount(second.id);
      assert.strictEqual(removed.status, 204, 'HTTP 204 status');
      let gone = await getOnHost(CUSTOM_DOMAIN, '/hello.txt');
      assert.strictEqual(gone.status, 404, 'the host URL answers 404 at once');

      let last = await unmount(first.id);
      assert.strictEqual(
        last.status,
        204,
        'the canonical host URL can go once it is the only one',
      );
      assert.strictEqual((await list()).body.data.length, 0);
    });

    // The index passes started on this realm after the job with id `after`.
    // Each asks for a fresh pass, so it never rides on one already running.
    async function reindexJobsAfter(after: number): Promise<number> {
      let rows = (await query(dbAdapter, [
        `SELECT count(*)::int AS count FROM jobs WHERE job_type = 'from-scratch-index' AND id >`,
        param(after),
        `AND args ->> 'realmURL' =`,
        param(REALM_URL),
        `AND args ->> 'freshPass' = 'true'`,
      ])) as { count: number }[];
      return rows[0].count;
    }

    async function lastJobId(): Promise<number> {
      let rows = (await query(dbAdapter, [
        `SELECT coalesce(max(id), 0)::int AS max FROM jobs`,
      ])) as { max: number }[];
      return rows[0].max;
    }

    async function batchRendersDefaultIndexInFull(): Promise<boolean> {
      let batch = await new IndexWriter(dbAdapter).createBatch(
        new URL(REALM_URL),
        new VirtualNetwork(),
        undefined,
        { prerenderHtmlOnly: true },
      );
      return batch.prerenderDefaultIndex;
    }

    test('an index batch renders the default index card in full only while the realm has a host URL', async function (assert) {
      assert.false(
        await batchRendersDefaultIndexInFull(),
        'not before the realm has a host URL',
      );
      let mounted = (await mount(SPACE_URL)).body.data;
      assert.true(
        await batchRendersDefaultIndexInFull(),
        'once the realm has a host URL',
      );
      await unmount(mounted.id);
      assert.false(
        await batchRendersDefaultIndexInFull(),
        'not after its last host URL is removed',
      );
    });

    test('the realm is indexed again when it gets its first host URL or loses its last one', async function (assert) {
      let before = await lastJobId();
      let first = (await mount(SPACE_URL)).body.data;
      assert.strictEqual(
        await reindexJobsAfter(before),
        1,
        'the first host URL starts an index pass',
      );

      before = await lastJobId();
      let second = (await mount(`http://${CUSTOM_DOMAIN}/`)).body.data;
      assert.false(second.attributes.isCanonical);
      await unmount(second.id);
      assert.strictEqual(
        await reindexJobsAfter(before),
        0,
        'a host URL that is neither the first nor the last starts none',
      );

      before = await lastJobId();
      await unmount(first.id);
      assert.strictEqual(
        await reindexJobsAfter(before),
        1,
        'removing the last host URL starts an index pass',
      );
    });

    // Records the `host_urls` events the realm sends while `fn` runs.
    async function hostURLsEventsDuring(
      fn: () => Promise<void>,
    ): Promise<unknown[]> {
      let events: unknown[] = [];
      let original = testRealmAdapter.broadcastRealmEvent;
      testRealmAdapter.broadcastRealmEvent = (async (event, ...rest) => {
        if (event.eventName === 'host_urls') {
          events.push(event);
          return;
        }
        return await original.call(testRealmAdapter, event, ...rest);
      }) as RealmAdapter['broadcastRealmEvent'];
      try {
        await fn();
      } finally {
        testRealmAdapter.broadcastRealmEvent = original;
      }
      return events;
    }

    test('a mount, an unmount and a new canonical host URL each send the realm’s host_urls event', async function (assert) {
      let event = { eventName: 'host_urls', realmURL: REALM_URL };
      let first: { id: string } | undefined;
      assert.deepEqual(
        await hostURLsEventsDuring(async () => {
          first = (await mount(SPACE_URL)).body.data;
        }),
        [event],
        'a mount sends it',
      );

      let second: { id: string } | undefined;
      await hostURLsEventsDuring(async () => {
        second = (await mount(`http://${CUSTOM_DOMAIN}/`)).body.data;
      });
      assert.deepEqual(
        await hostURLsEventsDuring(async () => {
          let marked = await setCanonical(second!.id);
          assert.strictEqual(marked.status, 200, 'HTTP 200 status');
        }),
        [event],
        'marking another host URL canonical sends it',
      );

      assert.deepEqual(
        await hostURLsEventsDuring(async () => {
          let removed = await unmount(first!.id);
          assert.strictEqual(removed.status, 204, 'HTTP 204 status');
        }),
        [event],
        'an unmount sends it',
      );

      assert.deepEqual(
        await hostURLsEventsDuring(async () => {
          let refused = await unmount(second!.id, READER);
          assert.strictEqual(refused.status, 403, 'HTTP 403 status');
        }),
        [],
        'a refused change sends nothing',
      );
    });

    test('a Boxel Space host URL must be the realm’s name in its owner’s Space', async function (assert) {
      let otherSpace = await mount('http://kiwi.localhost/test/');
      assert.strictEqual(otherSpace.status, 422, 'not another user’s Space');
      assert.true(otherSpace.body.errors[0].includes('mango'));

      let otherPath = await mount('http://mango.localhost/elsewhere/');
      assert.strictEqual(otherPath.status, 422, 'not another path');
      assert.true(otherPath.body.errors[0].includes('/test/'));
    });

    test('a host URL must be on a domain the deployment allows', async function (assert) {
      let response = await mount('http://mango.example.org/test/');
      assert.strictEqual(response.status, 422, 'HTTP 422 status');
      assert.true(response.body.errors[0].includes('localhost'));
    });

    test('mounting at a site name the caller claimed binds the claim, and unmounting frees it', async function (assert) {
      await claimSiteName(OWNER, 'my-site.localhost');

      let mounted = await mount('http://my-site.localhost/');
      assert.strictEqual(mounted.status, 201, 'HTTP 201 status');
      assert.strictEqual(mounted.body.data.attributes.kind, 'site-name');
      assert.strictEqual(
        (await claimOf('my-site.localhost')).realm_id,
        realmId,
        'the claim names the realm',
      );

      let removed = await unmount(mounted.body.data.id);
      assert.strictEqual(removed.status, 204, 'HTTP 204 status');
      assert.notStrictEqual(
        (await claimOf('my-site.localhost')).removed_at,
        null,
        'the site name is free to claim again',
      );
    });

    test('a mounted site name’s claim can’t be released until the site name is unmounted', async function (assert) {
      await claimSiteName(OWNER, 'kept.localhost');
      let mounted = (await mount('http://kept.localhost/')).body.data;
      let [claim] = (await query(dbAdapter, [
        `SELECT id FROM claimed_domains_for_sites WHERE hostname = 'kept.localhost'`,
      ])) as { id: string }[];

      let refused = await request
        .delete(`/_boxel-claimed-domains/${claim.id}`)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(refused.status, 409, 'HTTP 409 status');
      assert.true(refused.body.errors[0].includes('Unmount'));
      assert.strictEqual(
        (await claimOf('kept.localhost')).removed_at,
        null,
        'the claim stays',
      );
      let served = await getOnHost('kept.localhost', '/hello.txt');
      assert.strictEqual(served.status, 200, 'the site name still serves');

      assert.strictEqual((await unmount(mounted.id)).status, 204);
      assert.notStrictEqual(
        (await claimOf('kept.localhost')).removed_at,
        null,
        'unmounting frees the site name',
      );
    });

    test('unmounting a site name releases only the claim bound to the realm', async function (assert) {
      // A host URL whose site name is claimed by another user for another
      // realm.
      await claimSiteName(OTHER, 'stale.localhost');
      let [row] = (await query(dbAdapter, [
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(realmId),
        `, 'site-name', 'stale.localhost', '/', true,`,
        param(OWNER),
        `) RETURNING id`,
      ])) as { id: string }[];

      assert.strictEqual((await unmount(row.id)).status, 204);
      assert.strictEqual(
        (await claimOf('stale.localhost')).removed_at,
        null,
        'the other user’s claim stays',
      );
    });

    test('a mount that loses to another realm’s host URL leaves the claim unbound', async function (assert) {
      let otherId = await register(
        new URL('mango/taken/', testRealmURL).href,
        'taken-realm',
      );
      await query(dbAdapter, [
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(otherId),
        `, 'site-name', 'taken.localhost', '/', true,`,
        param(OWNER),
        `)`,
      ]);
      await claimSiteName(OWNER, 'taken.localhost');

      let response = await mount('http://taken.localhost/');
      assert.strictEqual(response.status, 409, 'HTTP 409 status');
      assert.strictEqual(
        (await claimOf('taken.localhost')).realm_id,
        null,
        'the claim is not bound to the realm that lost',
      );
    });

    test('refuses a site name nobody claimed, or another user claimed', async function (assert) {
      let unclaimed = await mount('http://nobody.localhost/');
      assert.strictEqual(unclaimed.status, 422, 'HTTP 422 status');
      assert.true(unclaimed.body.errors[0].includes('not claimed'));

      await claimSiteName(OTHER, 'theirs.localhost');
      let theirs = await mount('http://theirs.localhost/');
      assert.strictEqual(theirs.status, 422, 'HTTP 422 status');
      assert.true(theirs.body.errors[0].includes('another user'));
    });

    test('a site name already bound to the realm can be mounted by another administrator', async function (assert) {
      await claimSiteName(OWNER, 'shared.localhost');
      await query(dbAdapter, [
        `UPDATE claimed_domains_for_sites SET realm_id =`,
        param(realmId),
        `WHERE hostname = 'shared.localhost'`,
      ]);

      let response = await mount('http://shared.localhost/', WRITER);
      assert.strictEqual(response.status, 201, 'HTTP 201 status');
    });

    test('only a direct writer of the realm may manage its host URLs', async function (assert) {
      let byWriter = await mount(SPACE_URL, WRITER);
      assert.strictEqual(byWriter.status, 201, 'a direct writer may mount');

      let byReader = await mount(`http://${CUSTOM_DOMAIN}/`, READER);
      assert.strictEqual(byReader.status, 403, 'a reader may not mount');
      assert.strictEqual((await list(READER)).status, 403);
      assert.strictEqual(
        (await setCanonical(byWriter.body.data.id, READER)).status,
        403,
      );
      assert.strictEqual(
        (await unmount(byWriter.body.data.id, READER)).status,
        403,
      );
    });

    test('a custom domain is allowed only for the realm the deployment names', async function (assert) {
      let otherRealmURL = new URL('mango/other/', testRealmURL).href;
      await register(otherRealmURL, 'other-realm');
      await insertPermissions(dbAdapter, new URL(otherRealmURL), {
        [OWNER]: DEFAULT_PERMISSIONS,
      });

      let response = await mount(
        `http://${CUSTOM_DOMAIN}/`,
        OWNER,
        otherRealmURL,
      );
      assert.strictEqual(response.status, 422, 'HTTP 422 status');
      assert.true(response.body.errors[0].includes('not allowed'));
    });

    test('refuses a second mount at the same host URL', async function (assert) {
      assert.strictEqual((await mount(SPACE_URL)).status, 201);
      let again = await mount(SPACE_URL);
      assert.strictEqual(again.status, 409, 'HTTP 409 status');
    });

    test('refuses a realm whose home page a visitor who is not signed in can’t read, naming it', async function (assert) {
      await query(dbAdapter, [
        `DELETE FROM realm_user_permissions WHERE username = '*' AND realm_url =`,
        param(REALM_URL),
      ]);

      let response = await mount(SPACE_URL);
      assert.strictEqual(response.status, 422, 'HTTP 422 status');
      assert.true(
        response.body.errors[0].includes(`${REALM_URL}index`),
        'the error names the home card',
      );
      assert.strictEqual((await list()).body.data.length, 0);
    });

    test('reports whether a visitor who is not signed in can view the realm’s home page', async function (assert) {
      let response = await homePageCheck();
      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(response.body.data.type, 'home-page-check');
      assert.strictEqual(response.body.data.id, REALM_URL);
      let report = response.body.data.attributes;
      assert.strictEqual(report.homeCardId, `${REALM_URL}index`);
      assert.true(report.homeCardReadable, 'the home card is readable');
      assert.deepEqual(report.unloadableModules, []);
      assert.true(report.anonymousCanView, 'the realm can be mounted');
    });

    test('the home page check names what a visitor who is not signed in can’t view', async function (assert) {
      await query(dbAdapter, [
        `DELETE FROM realm_user_permissions WHERE username = '*' AND realm_url =`,
        param(REALM_URL),
      ]);

      let response = await homePageCheck();
      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let report = response.body.data.attributes;
      assert.false(report.homeCardReadable, 'the home card is not readable');
      assert.notStrictEqual(report.homeCardStatus, 200);
      assert.true(
        report.unloadableModules.some(
          ({ url }: { url: string }) => url === `${REALM_URL}home`,
        ),
        'the report names the home card’s module',
      );
      assert.false(report.anonymousCanView, 'the realm can’t be mounted');
    });

    test('only a direct writer of the realm may ask for the home page check', async function (assert) {
      assert.strictEqual((await homePageCheck(WRITER)).status, 200);
      assert.strictEqual((await homePageCheck(READER)).status, 403);
      let noRealm = await request
        .get('/_host-urls/home-page-check')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(noRealm.status, 400, 'a realm URL is required');
    });

    test('deleting a realm removes its host URLs and frees their site names', async function (assert) {
      let doomedURL = new URL('mango/doomed/', testRealmURL).href;
      let doomedId = await register(doomedURL, 'doomed-realm');
      await insertPermissions(dbAdapter, new URL(doomedURL), {
        [OWNER]: DEFAULT_PERMISSIONS,
      });
      await claimSiteName(OWNER, 'doomed.localhost');
      await query(dbAdapter, [
        `UPDATE claimed_domains_for_sites SET realm_id =`,
        param(doomedId),
        `WHERE hostname = 'doomed.localhost'`,
      ]);
      await query(dbAdapter, [
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(doomedId),
        `, 'site-name', 'doomed.localhost', '/', true,`,
        param(OWNER),
        `)`,
      ]);

      let response = await request
        .delete('/_delete-realm')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(OWNER))
        .send(JSON.stringify({ data: { type: 'realm', id: doomedURL } }));
      assert.strictEqual(response.status, 204, 'HTTP 204 status');

      let rows = await query(dbAdapter, [
        `SELECT 1 FROM realm_host_urls WHERE realm_id =`,
        param(doomedId),
      ]);
      assert.strictEqual(rows.length, 0, 'the host URLs are gone');
      assert.notStrictEqual(
        (await claimOf('doomed.localhost')).removed_at,
        null,
        'the site name is free to claim again',
      );
    });

    test('takes over a legacy address in the owner’s Space, which serves throughout, and unpublishes the copy', async function (assert) {
      let copyDir = await publishLegacyCopy(SPACE_URL);
      let listed = await list();
      assert.deepEqual(listed.body.meta.legacySites, [
        { url: SPACE_URL, canTakeOver: true },
      ]);
      let before = await getOnHost('mango.localhost', '/test/hello.txt');
      assert.strictEqual(before.text, 'hello from the old copy');

      let takeover = takeOver(SPACE_URL).then((response) => response);
      let settled = false;
      takeover.then(
        () => (settled = true),
        () => (settled = true),
      );
      let served: string[] = [];
      while (!settled) {
        let response = await getOnHost('mango.localhost', '/test/hello.txt');
        served.push(`${response.status} ${response.text}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      let response = await takeover;

      assert.strictEqual(response.status, 201, 'HTTP 201 status');
      assert.deepEqual(response.body.data.attributes, {
        realmURL: REALM_URL,
        url: SPACE_URL,
        kind: 'boxel-space',
        isCanonical: true,
        connect: false,
      });
      assert.true(served.length > 1, 'the address was read while it ran');
      assert.deepEqual(
        served.filter(
          (line) =>
            line !== '200 hello from the old copy' &&
            line !== '200 hello from the realm',
        ),
        [],
        'every read while it ran got the copy or the realm',
      );
      let after = await getOnHost('mango.localhost', '/test/hello.txt');
      assert.strictEqual(after.text, 'hello from the realm');
      assert.false(await isPublished(SPACE_URL), 'the copy is unregistered');
      assert.false(pathExistsSync(copyDir), 'the copy’s files are gone');
      assert.deepEqual((await list()).body.meta.legacySites, []);
    });

    test('keeps the files of a copy whose address is taken over, edits included, in a workspace only the caller can open', async function (assert) {
      let copyDir = await publishLegacyCopy(SPACE_URL);
      writeFileSync(join(copyDir, 'edited.txt'), 'edited in the copy alone');
      assert.strictEqual((await takeOver(SPACE_URL, WRITER)).status, 201);

      let endpoint = `test-legacy-published-site-${basename(copyDir)}`;
      let path = `/kiwi/${endpoint}/`;
      assert.deepEqual(await keptWorkspaces(), [path]);
      let url = new URL(path, testRealmURL);
      assert.deepEqual(
        await fetchRealmPermissions(dbAdapter, url),
        { [WRITER]: DEFAULT_PERMISSIONS },
        'nobody else has a permission in it',
      );
      let config = readJSONSync(
        join(realmsRootPath, 'kiwi', endpoint, 'realm.json'),
      );
      assert.strictEqual(
        config.data.attributes.cardInfo.name,
        'Test (legacy published site)',
      );
      assert.notOk(
        config.data.attributes.policy,
        'no policy admits anyone else',
      );

      let read = (token?: string) => {
        let get = request
          .get(`${path}edited.txt`)
          .set('Accept', SupportedMimeType.CardSource);
        return token ? get.set('Authorization', `Bearer ${token}`) : get;
      };
      assert.strictEqual((await read()).status, 401, 'a visitor is refused');
      let served = await read(
        createRealmServerJWT(
          {
            user: WRITER,
            realm: url.href,
            permissions: DEFAULT_PERMISSIONS,
            sessionRoom: 'session-room-test',
            realmServerURL: new URL('/', testRealmURL).href,
          } as any,
          realmSecretSeed,
        ),
      );
      assert.strictEqual(served.status, 200, 'HTTP 200 status');
      assert.strictEqual(served.text, 'edited in the copy alone');
    });

    test('two takeovers of one legacy address at once keep the copy once', async function (assert) {
      await publishLegacyCopy(SPACE_URL);
      let responses = await Promise.all([
        takeOver(SPACE_URL),
        takeOver(SPACE_URL),
      ]);
      assert.deepEqual(
        responses.map(({ status }) => status),
        [201, 201],
      );
      assert.false(await isPublished(SPACE_URL));
      assert.strictEqual((await keptWorkspaces()).length, 1);
    });

    test('a takeover run again after removing the copy failed keeps the copy once, with every file', async function (assert) {
      let copyDir = await publishLegacyCopy(SPACE_URL);
      writeFileSync(join(copyDir, 'edited.txt'), 'edited in the copy alone');
      await query(dbAdapter, [
        `CREATE FUNCTION refuse_unpublish() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'unpublishing fails'; END $$ LANGUAGE plpgsql`,
      ]);
      await query(dbAdapter, [
        `CREATE TRIGGER refuse_unpublish BEFORE DELETE ON realm_registry FOR EACH ROW WHEN (OLD.kind = 'published') EXECUTE FUNCTION refuse_unpublish()`,
      ]);
      assert.strictEqual((await takeOver(SPACE_URL)).status, 500);
      assert.true(await isPublished(SPACE_URL), 'the copy is still there');
      let kept = await keptWorkspaces();
      assert.strictEqual(kept.length, 1, 'its files are kept');

      // As a removal that got further leaves it.
      removeSync(join(copyDir, 'edited.txt'));
      await query(dbAdapter, [
        `DROP TRIGGER refuse_unpublish ON realm_registry`,
      ]);
      let finished = await takeOver(SPACE_URL, WRITER);
      assert.strictEqual(finished.status, 201);
      assert.strictEqual(
        finished.body.meta.keptBy,
        OWNER,
        'the workspace is the one who started the takeover’s',
      );
      assert.false(await isPublished(SPACE_URL), 'the copy is unpublished');
      assert.deepEqual(await keptWorkspaces(), kept, 'in the same workspace');
      for (let file of ['hello.txt', 'edited.txt']) {
        assert.true(pathExistsSync(join(realmsRootPath, kept[0], file)), file);
      }
      assert.deepEqual(
        readdirSync(join(realmsRootPath, '_published')),
        [],
        'nothing of the copy is left',
      );
    });

    test('a session for a copy can’t write to the realm that took over its address', async function (assert) {
      await publishLegacyCopy(SPACE_URL);
      assert.strictEqual((await takeOver(SPACE_URL)).status, 201);

      let write = (realm: string, content: string) =>
        request
          .post('/test/hello.txt')
          .set('Host', 'mango.localhost')
          .set('Accept', SupportedMimeType.CardSource)
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              {
                user: OWNER,
                realm,
                permissions: DEFAULT_PERMISSIONS,
                sessionRoom: 'session-room-test',
                realmServerURL: new URL('/', testRealmURL).href,
              } as any,
              realmSecretSeed,
            )}`,
          )
          .send(content);
      let served = async () =>
        (await getOnHost('mango.localhost', '/test/hello.txt')).text;

      let refused = await write(SPACE_URL, 'an edit meant for the copy');
      assert.strictEqual(refused.status, 403, 'HTTP 403 status');
      assert.strictEqual(await served(), 'hello from the realm');

      let accepted = await write(REALM_URL, 'an edit meant for the realm');
      assert.strictEqual(accepted.status, 204, 'HTTP 204 status');
      assert.strictEqual(await served(), 'an edit meant for the realm');
    });

    test('taking over a legacy address at an unclaimed site name claims the name for the caller', async function (assert) {
      let siteURL = 'http://oldshop.localhost/';
      let siteCopy = await publishLegacyCopy(siteURL);

      let response = await takeOver(siteURL);
      assert.strictEqual(response.status, 201, 'HTTP 201 status');
      assert.strictEqual(response.body.data.attributes.kind, 'site-name');
      let claim = await claimOf('oldshop.localhost');
      assert.strictEqual(claim?.realm_id, realmId, 'the claim is the realm’s');
      assert.strictEqual(claim?.removed_at, null);
      assert.false(await isPublished(siteURL));

      let spaceCopy = await publishLegacyCopy(SPACE_URL);
      assert.strictEqual((await takeOver(SPACE_URL)).status, 201);
      assert.deepEqual(
        (await keptWorkspaces()).sort(),
        [siteCopy, spaceCopy]
          .map(
            (copyDir) =>
              `/mango/test-legacy-published-site-${basename(copyDir)}/`,
          )
          .sort(),
        'a second copy gets a workspace of its own',
      );
    });

    test('a takeover run again keeps the copy’s files when another copy was taken over in between', async function (assert) {
      let siteURL = 'http://oldshop.localhost/';
      let copyDir = await publishLegacyCopy(siteURL);
      writeFileSync(join(copyDir, 'edited.txt'), 'edited in the copy alone');
      // A `realm.json` that can't be read as a file fails the takeover before
      // the workspace is made.
      let config = join(copyDir, 'realm.json');
      let contents = readFileSync(config, 'utf8');
      removeSync(config);
      ensureDirSync(config);
      assert.strictEqual((await takeOver(siteURL)).status, 500);
      assert.deepEqual(await keptWorkspaces(), [], 'no workspace is made');

      await publishLegacyCopy(SPACE_URL);
      assert.strictEqual((await takeOver(SPACE_URL)).status, 201);

      removeSync(config);
      writeFileSync(config, contents);
      assert.strictEqual((await takeOver(siteURL)).status, 201);
      assert.false(await isPublished(siteURL), 'the copy is unpublished');
      let kept = await keptWorkspaces();
      assert.strictEqual(kept.length, 2, 'each copy has its own workspace');
      assert.strictEqual(
        kept.filter((path) =>
          pathExistsSync(join(realmsRootPath, path, 'edited.txt')),
        ).length,
        1,
        'the edited file is kept',
      );
    });

    test('refuses to take over a legacy address while a visitor who is not signed in can’t view the home page, and the copy keeps serving', async function (assert) {
      await publishLegacyCopy(SPACE_URL);
      await query(dbAdapter, [
        `DELETE FROM realm_user_permissions WHERE username = '*' AND realm_url =`,
        param(REALM_URL),
      ]);

      let response = await takeOver(SPACE_URL);
      assert.strictEqual(response.status, 422, 'HTTP 422 status');
      assert.true(
        response.body.errors[0].startsWith("The address can't be used yet"),
        response.body.errors[0],
      );
      assert.strictEqual((await list()).body.data.length, 0, 'no host URL');
      assert.true(await isPublished(SPACE_URL), 'the copy stays');
      assert.deepEqual(await keptWorkspaces(), [], 'no workspace is made');
      let served = await getOnHost('mango.localhost', '/test/hello.txt');
      assert.strictEqual(served.text, 'hello from the old copy');
    });

    test('a legacy address the realm can’t be mounted at is listed as such, and taking it over is refused', async function (assert) {
      let unlistedURL = 'http://mango.localhost/k3j4h5g6/';
      await publishLegacyCopy(unlistedURL);

      assert.deepEqual((await list()).body.meta.legacySites, [
        { url: unlistedURL, canTakeOver: false },
      ]);
      let response = await takeOver(unlistedURL);
      assert.strictEqual(response.status, 422, 'HTTP 422 status');
      assert.true(
        response.body.errors[0].includes("can't keep its address"),
        response.body.errors[0],
      );
      assert.true(await isPublished(unlistedURL), 'the copy stays');
    });

    test('a legacy address at a site name another user claimed is listed as one the realm can’t take over', async function (assert) {
      let siteURL = 'http://theirshop.localhost/';
      await publishLegacyCopy(siteURL);
      await claimSiteName(READER, 'theirshop.localhost');

      assert.deepEqual((await list()).body.meta.legacySites, [
        { url: siteURL, canTakeOver: false },
      ]);
      assert.strictEqual((await takeOver(siteURL)).status, 422);
      assert.true(await isPublished(siteURL), 'the copy stays');
    });

    test('a takeover that stopped after storing the host URL is finished by taking over again, and can’t be unmounted while the copy is there', async function (assert) {
      await publishLegacyCopy(SPACE_URL);
      let [{ id }] = (await query(dbAdapter, [
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(realmId),
        `, 'boxel-space', 'mango.localhost', '/test/', true,`,
        param(OWNER),
        `) RETURNING id`,
      ])) as { id: string }[];

      // Unmounting would let the copy answer at the address again.
      let unmounted = await unmount(id);
      assert.strictEqual(unmounted.status, 422, 'HTTP 422 status');
      assert.true(
        unmounted.body.errors[0].startsWith('The legacy workspace at'),
        unmounted.body.errors[0],
      );
      let [stillMounted] = (await query(dbAdapter, [
        `SELECT id FROM realm_host_urls WHERE id =`,
        param(id),
      ])) as { id: string }[];
      assert.ok(stillMounted, 'the host URL stays');

      let response = await takeOver(SPACE_URL);
      assert.strictEqual(response.status, 201, 'HTTP 201 status');
      assert.strictEqual(response.body.data.id, id, 'the stored host URL');
      assert.false(await isPublished(SPACE_URL), 'the copy is unpublished');
      assert.strictEqual((await keptWorkspaces()).length, 1, 'and kept');
    });

    test('only an administrator of the realm may take over a legacy address, and only of a copy it published', async function (assert) {
      await publishLegacyCopy(SPACE_URL);
      assert.strictEqual((await takeOver(SPACE_URL, READER)).status, 403);
      let notACopy = await takeOver('http://mango.localhost/elsewhere/');
      assert.strictEqual(notACopy.status, 404, 'HTTP 404 status');
      assert.true(await isPublished(SPACE_URL), 'the copy stays');
    });

    // boxel-cli calls these routes with a Boxel API OAuth token. Each scope's
    // route map admits them, and the handlers still admit only a realm's
    // administrators (ADR 033 §1.6).
    module('with a Boxel API OAuth token', function () {
      async function oauthCaller(
        user: string,
        scope = 'boxel:read boxel:write',
      ): Promise<Caller> {
        return {
          oauthToken: await boxelApiToken(dbAdapter, user, BOXEL_API, scope),
        };
      }

      function availability(subdomain: string, caller: Caller) {
        return request
          .get('/_check-boxel-domain-availability')
          .query({ subdomain })
          .set('Accept', 'application/json')
          .set('Authorization', auth(caller));
      }

      function postClaim(hostname: string, caller: Caller) {
        return request
          .post('/_boxel-claimed-domains')
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Content-Type', 'application/json')
          .set('Authorization', auth(caller))
          .send(
            JSON.stringify({
              data: {
                type: 'claimed-domain',
                attributes: { source_realm_url: REALM_URL, hostname },
              },
            }),
          );
      }

      function getClaim(caller: Caller) {
        return request
          .get('/_boxel-claimed-domains')
          .query({ source_realm_url: REALM_URL })
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Authorization', auth(caller));
      }

      function deleteClaim(id: string, caller: Caller) {
        return request
          .delete(`/_boxel-claimed-domains/${id}`)
          .set('Authorization', auth(caller));
      }

      test('a boxel:write token of an administrator mounts, marks canonical, lists and unmounts the realm’s host URLs', async function (assert) {
        let writer = await oauthCaller(WRITER);

        assert.strictEqual(
          (await homePageCheck(writer)).status,
          200,
          'the home page check answers',
        );
        let first = await mount(SPACE_URL, writer);
        assert.strictEqual(first.status, 201, 'mounts in the owner’s Space');
        assert.true(first.body.data.attributes.isCanonical);
        let second = await mount(`http://${CUSTOM_DOMAIN}/`, writer);
        assert.strictEqual(second.status, 201, 'mounts at the custom domain');

        let marked = await setCanonical(second.body.data.id, writer);
        assert.strictEqual(marked.status, 200, 'marks a host URL canonical');
        assert.true(marked.body.data.attributes.isCanonical);

        let listed = await list(writer);
        assert.strictEqual(listed.status, 200, 'lists the host URLs');
        assert.strictEqual(listed.body.data.length, 2);
        assert.strictEqual(listed.body.meta.boxelSpaceURL, SPACE_URL);

        let createdBy = (await query(dbAdapter, [
          `SELECT DISTINCT created_by FROM realm_host_urls WHERE realm_id =`,
          param(realmId),
        ])) as { created_by: string }[];
        assert.deepEqual(
          createdBy.map((row) => row.created_by),
          [WRITER],
          'each host URL records the token’s user as who mounted it',
        );

        let removed = await unmount(first.body.data.id, writer);
        assert.strictEqual(removed.status, 204, 'unmounts a host URL');
        assert.strictEqual((await list(writer)).body.data.length, 1);
      });

      test('a boxel:write token claims a site name, mounts the realm there, and releases the name', async function (assert) {
        let owner = await oauthCaller(OWNER);

        let free = await availability('oauth-site', owner);
        assert.strictEqual(free.status, 200, 'the availability check answers');
        assert.true(free.body.available, 'the site name is free');

        let claimed = await postClaim('oauth-site.localhost', owner);
        assert.strictEqual(claimed.status, 201, 'claims the site name');
        let claimId = claimed.body.data.id;
        let read = await getClaim(owner);
        assert.strictEqual(read.status, 200, 'reads its own claim');
        assert.strictEqual(
          read.body.data.attributes.hostname,
          'oauth-site.localhost',
        );

        let mounted = await mount('http://oauth-site.localhost/', owner);
        assert.strictEqual(mounted.status, 201, 'mounts at the claimed name');
        assert.strictEqual(mounted.body.data.attributes.kind, 'site-name');
        assert.strictEqual(
          (await claimOf('oauth-site.localhost')).realm_id,
          realmId,
          'the mount binds the claim to the realm',
        );

        assert.strictEqual(
          (await unmount(mounted.body.data.id, owner)).status,
          204,
          'unmounts the site name',
        );
        assert.strictEqual(
          (await postClaim('oauth-site.localhost', owner)).status,
          201,
          'the unmount freed the name to claim again',
        );
        let reclaimed = await getClaim(owner);
        assert.strictEqual(
          (await deleteClaim(reclaimed.body.data.id, owner)).status,
          204,
          'releases the claim',
        );
        assert.notStrictEqual(reclaimed.body.data.id, claimId);
        assert.strictEqual(
          (await getClaim(owner)).status,
          404,
          'the token’s user holds no claim for the realm any more',
        );
      });

      test('a boxel:read token reads the host URLs and checks, and is refused every change', async function (assert) {
        let mounted = (await mount(SPACE_URL)).body.data;
        await claimSiteName(OWNER, 'read-only.localhost');
        let [{ id: claimId }] = (await query(dbAdapter, [
          `SELECT id FROM claimed_domains_for_sites WHERE hostname = 'read-only.localhost'`,
        ])) as { id: string }[];
        let readOnly = await oauthCaller(OWNER, 'boxel:read');

        assert.strictEqual((await list(readOnly)).status, 200, 'lists');
        assert.strictEqual(
          (await homePageCheck(readOnly)).status,
          200,
          'asks for the home page check',
        );
        assert.strictEqual(
          (await availability('another-site', readOnly)).status,
          200,
          'asks whether a site name is free',
        );
        assert.strictEqual(
          (await getClaim(readOnly)).status,
          404,
          'reads its user’s claim for the realm, of which there is none',
        );

        let refusals = {
          mount: await mount(`http://${CUSTOM_DOMAIN}/`, readOnly),
          'mark canonical': await setCanonical(mounted.id, readOnly),
          unmount: await unmount(mounted.id, readOnly),
          claim: await postClaim('another-site.localhost', readOnly),
          'release a claim': await deleteClaim(claimId, readOnly),
        };
        for (let [change, response] of Object.entries(refusals)) {
          assert.strictEqual(response.status, 403, `${change}: HTTP 403`);
          assert.true(
            /error="insufficient_scope", .*scope="boxel:read boxel:write"/.test(
              response.headers['www-authenticate'] ?? '',
            ),
            `${change}: names the held scope and the missing one: ${response.headers['www-authenticate']}`,
          );
        }
        assert.strictEqual(
          (await list()).body.data.length,
          1,
          'the realm’s host URLs are as they were',
        );
        assert.strictEqual(
          (await claimOf('read-only.localhost')).removed_at,
          null,
          'the claim is held still',
        );
      });

      test('a boxel:write token of a user who doesn’t administer the realm is refused', async function (assert) {
        let nonAdmin = await oauthCaller(READER);
        assert.strictEqual((await list(nonAdmin)).status, 403, 'list: 403');
        assert.strictEqual(
          (await homePageCheck(nonAdmin)).status,
          403,
          'home page check: 403',
        );
        assert.strictEqual(
          (await mount(SPACE_URL, nonAdmin)).status,
          403,
          'mount: 403',
        );
      });

      test('a legacy address is taken over with an administrator’s boxel:write token, and not with a boxel:read one', async function (assert) {
        await publishLegacyCopy(SPACE_URL);
        let readOnly = await oauthCaller(OWNER, 'boxel:read');
        assert.strictEqual((await takeOver(SPACE_URL, readOnly)).status, 403);
        assert.true(await isPublished(SPACE_URL), 'the copy stays');

        let writer = await oauthCaller(OWNER);
        assert.strictEqual((await takeOver(SPACE_URL, writer)).status, 201);
        assert.false(await isPublished(SPACE_URL), 'the copy is deleted');
      });
    });
  });
});

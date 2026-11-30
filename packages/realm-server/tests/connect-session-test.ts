import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  param,
  query,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmPermissions,
} from '@cardstack/runtime-common';
import { revokeUserSessions } from '@cardstack/runtime-common/db-queries/user-queries';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

// Boxel Connect (ADR 052), on two realms:
// - Site: its writer and reader have their own rows, and its policy, in the
//   Org realm, lets the visitor read its Home cards and nothing else. It is
//   served at the root of `site.localhost` with Connect on, at the root of
//   `quiet.localhost` with Connect off, and under `/shop/` on
//   `space.localhost`.
// - Other: only its owner and the reader may read it. It is served at the
//   root of `other.localhost` with Connect on.
const SITE = 'http://127.0.0.1:4444/site/';
const OTHER = 'http://127.0.0.1:4444/other/';
const ORG = 'http://127.0.0.1:4444/org/';
const SITE_POLICY = `${ORG}policies/site`;

const OWNER = '@owner:localhost';
const WRITER = '@writer:localhost';
const READER = '@reader:localhost';
const VISITOR = '@visitor:localhost';

const SECURE_ORIGIN_URL = new URL('https://secure.connect.test/secure');
const SECURE_ORIGIN = SECURE_ORIGIN_URL.origin;

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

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

const SECRET_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Secret extends CardDef {
    @field note = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template><p><@fields.note /></p></template>
    };
  }
`;

function card(module: string, name: string, attributes: object) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module, name } },
    },
  });
}

const SITE_POLICY_CARD = JSON.stringify({
  data: {
    type: 'card',
    attributes: {
      rules: [
        {
          targetType: { module: `${SITE}home`, name: 'Home' },
          grants: [{ operation: 'read', where: `actor() == "${VISITOR}"` }],
        },
      ],
    },
    meta: { adoptsFrom: REALM_POLICY },
  },
});

function claimsOf(token: string): Record<string, any> {
  return JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  );
}

module(basename(import.meta.filename), function (hooks) {
  let realms: Realm[] = [];
  let server: Server;
  let request: SuperTest<Test>;
  let db: PgAdapter;
  let hostURLIds: Record<string, string> = {};

  setupCatalogTestSubset(hooks);

  async function start({
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }) {
    let owner: RealmPermissions = {
      [OWNER]: ['read', 'write', 'realm-owner'],
    };
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_1'),
      realms: [
        {
          realmURL: new URL(SITE),
          fileSystem: {
            'realm.json': realmConfigCardJSON({
              name: 'Site',
              policy: SITE_POLICY,
            }),
            'home.gts': HOME_MODULE,
            'secret.gts': SECRET_MODULE,
            'index.json': card('./home', 'Home', { headline: 'Welcome' }),
            'secret.json': card('./secret', 'Secret', { note: 'Top secret' }),
          },
          permissions: {
            ...owner,
            [WRITER]: ['read', 'write'],
            [READER]: ['read'],
          },
        },
        {
          realmURL: new URL(OTHER),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Other' }),
            'home.gts': HOME_MODULE,
            'index.json': card('./home', 'Home', { headline: 'Other' }),
          },
          permissions: { ...owner, [READER]: ['read'] },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/site.json': SITE_POLICY_CARD,
          },
          permissions: { ...owner },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      secureOriginURL: SECURE_ORIGIN_URL,
    });
    server = result.testRealmHttpServer;
    request = supertest(server);
    realms = result.realms;
  }

  async function stop() {
    for (let each of realms) {
      each.__testOnlyClearCaches();
      each.unsubscribe();
    }
    await closeServer(server);
    resetCatalogRealms();
  }

  async function realmIdFor(realmURL: string): Promise<string> {
    let rows = (await query(db, [
      `SELECT id FROM realm_registry WHERE url =`,
      param(realmURL),
    ])) as { id: string }[];
    if (rows[0]) {
      return rows[0].id;
    }
    rows = (await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(realmURL),
      `, 'source', `,
      param(`test/${realmURL}`),
      `, 'owner') RETURNING id`,
    ])) as { id: string }[];
    return rows[0].id;
  }

  async function addHostURL(
    realmURL: string,
    host: string,
    pathPrefix: string,
    { canonical, connect }: { canonical: boolean; connect: boolean },
  ) {
    let [row] = (await query(db, [
      `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by, connect_enabled) VALUES (`,
      param(await realmIdFor(realmURL)),
      `, 'site-name', `,
      param(host),
      `, `,
      param(pathPrefix),
      `, `,
      param(canonical),
      `, `,
      param(OWNER),
      `, `,
      param(connect),
      `) RETURNING id`,
    ])) as { id: string }[];
    hostURLIds[`${host}${pathPrefix}`] = row.id;
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      await start(args);
      return stop;
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      db = dbAdapter;
      hostURLIds = {};
      await start({ dbAdapter, publisher, runner });
      await addHostURL(SITE, 'site.localhost', '/', {
        canonical: true,
        connect: true,
      });
      await addHostURL(SITE, 'quiet.localhost', '/', {
        canonical: false,
        connect: false,
      });
      // Connect is never on for a Space path; the row says it is so the
      // refusal is the path prefix's alone.
      await addHostURL(SITE, 'space.localhost', '/shop/', {
        canonical: false,
        connect: true,
      });
      await addHostURL(OTHER, 'other.localhost', '/', {
        canonical: true,
        connect: true,
      });
    },
    afterEach: stop,
  });

  function mint(
    authorization: string,
    page: string,
    origin: string = SECURE_ORIGIN,
  ) {
    return request
      .post('/_secure-session/connect-session')
      .set('Authorization', authorization)
      .set('Origin', origin)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          data: { type: 'connect-session', attributes: { page } },
        }),
      );
  }

  async function connectAs(
    user: string,
    page = 'http://site.localhost/attendance/today',
  ): Promise<{ token: string; connectionId: string }> {
    let response = await mint(await secureSessionAuth(db, user), page);
    if (response.status !== 201) {
      throw new Error(`mint failed: ${response.status} ${response.text}`);
    }
    return response.body.data.attributes;
  }

  function readCard(token: string, url: string) {
    return request
      .get(new URL(url).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', `Bearer ${token}`);
  }

  function writeFile(token: string, assumeUser?: string) {
    let pending = request
      .post('/site/written.txt')
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain')
      .set('Authorization', `Bearer ${token}`);
    if (assumeUser) {
      pending = pending.set('X-Boxel-Assume-User', assumeUser);
    }
    return pending.send('written by a connected visitor');
  }

  function disconnect(token: string, realmPath = '/site/') {
    return request
      .delete(`${realmPath}_connect-session`)
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Authorization', `Bearer ${token}`);
  }

  function setConnect(id: string, connect: boolean, user = OWNER) {
    return request
      .patch(`/_host-urls/${id}`)
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT({ user, sessionRoom: 'session-room-test' }, realmSecretSeed)}`,
      )
      .send(
        JSON.stringify({
          data: { type: 'host-url', id, attributes: { connect } },
        }),
      );
  }

  module('minting', function () {
    test('a secure window gets a connect session for the realm its page’s host URL serves', async function (assert) {
      let response = await mint(
        await secureSessionAuth(db, WRITER),
        'http://site.localhost/attendance/today?x=1',
      );
      assert.strictEqual(response.status, 201, response.text);
      assert.strictEqual(response.body.data.type, 'connect-session');
      let { token, realmURL, connectionId, expiresAt } =
        response.body.data.attributes;
      assert.strictEqual(realmURL, SITE);
      let claims = claimsOf(token);
      assert.strictEqual(claims.user, WRITER);
      assert.strictEqual(claims.realm, SITE);
      assert.deepEqual(claims.connect, { id: connectionId });
      assert.deepEqual([...claims.permissions].sort(), ['read', 'write']);
      assert.strictEqual(claims.exp - claims.iat, 60 * 60, 'lives an hour');
      assert.strictEqual(Date.parse(expiresAt), claims.exp * 1000);

      let [row] = (await query(db, [
        `SELECT user_id, realm_id, host_url_id, ended_at FROM realm_connections WHERE id =`,
        param(connectionId),
      ])) as Record<string, unknown>[];
      assert.strictEqual(row.user_id, WRITER);
      assert.strictEqual(row.realm_id, await realmIdFor(SITE));
      assert.strictEqual(row.host_url_id, hostURLIds['site.localhost/']);
      assert.strictEqual(row.ended_at, null);
    });

    test('a visitor the realm admits only through its policy gets no permissions', async function (assert) {
      let { token } = await connectAs(VISITOR);
      assert.deepEqual(claimsOf(token).permissions, []);
    });

    test('a page whose host URL may not be connected on gets no session', async function (assert) {
      let auth = await secureSessionAuth(db, WRITER);
      for (let [page, why] of [
        ['http://unknown.localhost/', 'a page on no host URL'],
        ['http://quiet.localhost/', 'a host URL with Connect off'],
        ['http://space.localhost/shop/', 'a host URL under a path prefix'],
        [
          'https://site.localhost/attendance/today',
          'a page on another scheme than the realm server',
        ],
      ]) {
        let response = await mint(auth, page);
        assert.strictEqual(response.status, 403, `${why}: ${response.text}`);
        assert.strictEqual(
          response.body.errors[0].code,
          'connect-not-allowed',
          why,
        );
      }
      let [{ count }] = (await query(db, [
        `SELECT COUNT(*)::int AS count FROM realm_connections`,
      ])) as { count: number }[];
      assert.strictEqual(count, 0, 'no connection was recorded');
    });

    test('only a secure window’s live session mints one, and only from the secure origin', async function (assert) {
      let page = 'http://site.localhost/';
      let appSession = `Bearer ${createRealmServerJWT(
        { user: WRITER, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;
      let app = await mint(appSession, page);
      assert.strictEqual(app.status, 401, "the app's session mints none");
      assert.strictEqual(app.body.errors[0].code, 'signed-out');

      let cli = await mint(
        await secureSessionAuth(db, WRITER, { client: 'cli' }),
        page,
      );
      assert.strictEqual(cli.status, 401, "nor does the CLI's");

      let elsewhere = await mint(
        await secureSessionAuth(db, WRITER),
        page,
        'http://site.localhost',
      );
      assert.strictEqual(elsewhere.status, 403, 'nor another origin');
      assert.strictEqual(elsewhere.body.errors[0].code, 'forbidden');

      let bad = await mint(await secureSessionAuth(db, WRITER), 'not a url');
      assert.strictEqual(bad.status, 400, 'a page must be a URL');
    });
  });

  module('using a connect session', function () {
    test('it reads and writes its realm as the visitor’s own permissions allow', async function (assert) {
      let writer = await connectAs(WRITER);
      assert.strictEqual(
        (await readCard(writer.token, `${SITE}index`)).status,
        200,
      );
      let written = await writeFile(writer.token);
      assert.strictEqual(written.status, 204, written.text);

      let reader = await connectAs(READER);
      assert.strictEqual(
        (await readCard(reader.token, `${SITE}index`)).status,
        200,
      );
      assert.strictEqual(
        (await writeFile(reader.token)).status,
        403,
        'a reader may not write',
      );
    });

    test('a visitor the realm admits only through its policy reaches what the policy grants', async function (assert) {
      let { token } = await connectAs(VISITOR);
      let home = await readCard(token, `${SITE}index`);
      assert.strictEqual(home.status, 200, home.text);
      assert.notStrictEqual(
        (await readCard(token, `${SITE}secret`)).status,
        200,
        'not a card the policy does not open',
      );
      let written = await writeFile(token);
      assert.true(written.status >= 400, `not a write (${written.status})`);
    });

    test('it is refused by every other realm', async function (assert) {
      let { token } = await connectAs(READER);
      let other = await readCard(token, `${OTHER}index`);
      assert.strictEqual(
        other.status,
        401,
        'the reader may read Other, but not with a session for Site',
      );

      let fromOther = await connectAs(READER, 'http://other.localhost/');
      assert.strictEqual(claimsOf(fromOther.token).realm, OTHER);
      assert.strictEqual(
        (await readCard(fromOther.token, `${OTHER}index`)).status,
        200,
      );
      assert.strictEqual(
        (await readCard(fromOther.token, `${SITE}index`)).status,
        401,
        "Other's session is refused by Site",
      );
    });

    test('a capture it asks for is drawn as no one', async function (assert) {
      let { token } = await connectAs(WRITER);
      let url = `${SITE}_capture/index`;
      let response = await request
        .post('/site/_sign-capture-urls')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`)
        .send(JSON.stringify({ urls: [url] }));
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(
        response.body.signed[0],
        { url, signedUrl: url, expiresAt: null },
        'the URL comes back unsigned, as for a caller who is no one',
      );
    });

    test('it may not assume another user', async function (assert) {
      let { token } = await connectAs(WRITER);
      let response = await writeFile(token, OWNER);
      assert.strictEqual(response.status, 403, response.text);
    });

    test('every realm-server route refuses it', async function (assert) {
      let { token } = await connectAs(WRITER);
      let user = await request
        .get('/_user')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(user.status, 401, 'a jwtMiddleware route');

      let again = await mint(`Bearer ${token}`, 'http://site.localhost/');
      assert.strictEqual(again.status, 401, 'including the mint itself');

      let federated = await request
        .post('/_federated-info')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Authorization', `Bearer ${token}`)
        .send({ realms: [SITE] });
      assert.strictEqual(
        federated.status,
        401,
        'a multiRealmAuthorization route',
      );
    });
  });

  module('ending a connection', function () {
    test('disconnecting ends the connection, and only that one', async function (assert) {
      let first = await connectAs(WRITER);
      let second = await connectAs(WRITER);
      let response = await disconnect(first.token);
      assert.strictEqual(response.status, 204, response.text);
      assert.strictEqual(
        (await readCard(first.token, `${SITE}index`)).status,
        401,
        'the ended session is refused',
      );
      assert.strictEqual(
        (await readCard(second.token, `${SITE}index`)).status,
        200,
        'the other connection still works',
      );
      let [row] = (await query(db, [
        `SELECT ended_at FROM realm_connections WHERE id =`,
        param(first.connectionId),
      ])) as { ended_at: unknown }[];
      assert.notStrictEqual(row.ended_at, null, 'its row ended');
    });

    test('a visitor the realm admits only through its policy can disconnect', async function (assert) {
      let { token } = await connectAs(VISITOR);
      assert.strictEqual((await disconnect(token)).status, 204);
      assert.notStrictEqual(
        (await readCard(token, `${SITE}index`)).status,
        200,
      );
    });

    test('a realm disconnects only its own sessions', async function (assert) {
      let { token } = await connectAs(READER);
      assert.strictEqual(
        (await disconnect(token, '/other/')).status,
        401,
        "Other can't end Site's connection",
      );
      assert.strictEqual(
        (await readCard(token, `${SITE}index`)).status,
        200,
        'which still works',
      );
    });

    test('turning Connect off ends every connection made on the host URL', async function (assert) {
      let { token, connectionId } = await connectAs(WRITER);
      let id = hostURLIds['site.localhost/'];
      let response = await setConnect(id, false);
      assert.strictEqual(response.status, 200, response.text);
      assert.false(response.body.data.attributes.connect);
      assert.strictEqual(
        (await readCard(token, `${SITE}index`)).status,
        401,
        'the session is refused',
      );
      let [row] = (await query(db, [
        `SELECT ended_at FROM realm_connections WHERE id =`,
        param(connectionId),
      ])) as { ended_at: unknown }[];
      assert.notStrictEqual(row.ended_at, null, 'its row ended');

      let refused = await mint(
        await secureSessionAuth(db, WRITER),
        'http://site.localhost/',
      );
      assert.strictEqual(refused.status, 403, 'and no new one is minted');

      let on = await setConnect(id, true);
      assert.strictEqual(on.status, 200, on.text);
      assert.true(on.body.data.attributes.connect);
      assert.strictEqual(
        (await readCard(token, `${SITE}index`)).status,
        401,
        'turning it back on does not revive an ended connection',
      );
    });

    test('only an administrator turns Connect on, and only at the root of a host', async function (assert) {
      let reader = await setConnect(
        hostURLIds['quiet.localhost/'],
        true,
        READER,
      );
      assert.strictEqual(reader.status, 403, 'a reader may not');
      let space = await setConnect(hostURLIds['space.localhost/shop/'], true);
      assert.strictEqual(space.status, 422, 'nor on a Space path');
    });

    test('removing the host URL ends its connections', async function (assert) {
      let { token } = await connectAs(READER, 'http://other.localhost/');
      let removed = await request
        .delete(`/_host-urls/${hostURLIds['other.localhost/']}`)
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT({ user: OWNER, sessionRoom: 'session-room-test' }, realmSecretSeed)}`,
        );
      assert.strictEqual(removed.status, 204, removed.text);
      assert.strictEqual((await readCard(token, `${OTHER}index`)).status, 401);
    });

    test("revoking the visitor's sessions refuses their connect sessions", async function (assert) {
      let { token } = await connectAs(WRITER);
      assert.strictEqual((await readCard(token, `${SITE}index`)).status, 200);
      // Revocation refuses sessions issued before the second it records.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await revokeUserSessions(db, WRITER);
      assert.strictEqual((await readCard(token, `${SITE}index`)).status, 401);
    });
  });
});

import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import Koa from 'koa';
import Router from '@koa/router';
import supertest from 'supertest';
import jsonwebtoken from 'jsonwebtoken';
import type { PgAdapter } from '@cardstack/postgres';
import {
  insertPermissions,
  param,
  query,
  renderSessionSecret,
  VirtualNetwork,
  type Realm,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { jwtMiddleware, requesterOfRequest } from '../../middleware/index.ts';
import {
  getMultiRealmAuthorization,
  multiRealmAuthorization,
} from '../../middleware/multi-realm-authorization.ts';
import type { RealmRegistryReconciler } from '../../lib/realm-registry-reconciler.ts';
import { createJWT } from '../../utils/jwt.ts';
import { insertUser, realmSecretSeed, setupDB } from '../helpers/index.ts';

// ============================================================================
// The requester each middleware leaves on the request it admits, read by a
// handler behind it. No realm is mounted: the handlers here only echo what
// the middleware established.
// ============================================================================

const LEE = '@lee:localhost';
const SERVER = 'http://127.0.0.1:4444/';
const OWN = `${SERVER}own/`;
const PRIVATE = `${SERVER}private/`;
const PUBLIC = `${SERVER}public/`;

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
      await insertUser(db, LEE, 'cus_lee', null);
      for (let url of [OWN, PRIVATE, PUBLIC]) {
        await query(db, [
          'INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (',
          param(url),
          ", 'source', ",
          param(`test/${url}`),
          ", 'test-owner') ON CONFLICT (url) DO NOTHING",
        ]);
      }
      let owner: RealmPermissions = {
        '@owner:localhost': ['read', 'write', 'realm-owner'],
      };
      await insertPermissions(db, new URL(OWN), { ...owner, [LEE]: ['read'] });
      await insertPermissions(db, new URL(PRIVATE), { ...owner });
      await insertPermissions(db, new URL(PUBLIC), { ...owner, '*': ['read'] });
    },
  });

  function session(claims: Parameters<typeof createJWT>[0]) {
    let token = createJWT(claims, realmSecretSeed);
    let { iat } = jsonwebtoken.decode(token) as { iat: number };
    return { token, iat };
  }

  module('behind jwtMiddleware', function () {
    function app() {
      let app = new Koa();
      let router = new Router();
      router.get(
        '/_protected',
        jwtMiddleware(realmSecretSeed, db),
        async (ctxt) => {
          ctxt.status = 200;
          ctxt.body = requesterOfRequest(ctxt);
        },
      );
      app.use(router.routes());
      return app.callback();
    }

    test('a session is a user via session, issued when the token was', async function (assert) {
      let { token, iat } = session({
        user: LEE,
        sessionRoom: '!room:localhost',
      });
      let response = await supertest(app())
        .get('/_protected')
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(response.status, 200);
      assert.deepEqual(response.body, {
        kind: 'user',
        bearer: LEE,
        via: 'session',
        issuedAt: iat,
        limits: {},
      });
    });

    test('a session carrying realm authority under the bare seed is refused', async function (assert) {
      // Only a render session or a diagnostic session carries the claim, and
      // neither is signed under the bare seed.
      let { token } = session({
        user: LEE,
        sessionRoom: '',
        realmAuthority: true,
      });
      let response = await supertest(app())
        .get('/_protected')
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(response.status, 401);
    });
  });

  module('behind multiRealmAuthorization', function () {
    function app() {
      let app = new Koa();
      app.use(
        multiRealmAuthorization(
          {
            dbAdapter: db,
            matrixClient: { serverName: 'localhost' } as MatrixClient,
            realmSecretSeed,
            realms: [] as Realm[],
            // Every realm here is a registry row, which the middleware finds
            // in the database when the reconciler has not seen it.
            reconciler: {
              knownByUrl: new Map(),
            } as unknown as RealmRegistryReconciler,
            realmsRootPath: '/nonexistent',
            virtualNetwork: new VirtualNetwork(),
          },
          { unreadableRealms: 'carry' },
        ),
      );
      app.use(async (ctxt) => {
        ctxt.status = 200;
        ctxt.body = {
          requester: requesterOfRequest(ctxt),
          realmList: getMultiRealmAuthorization(ctxt).realmList,
          grantCandidates: getMultiRealmAuthorization(ctxt).grantCandidates,
        };
      });
      return app.callback();
    }

    function search(realms: string[], token?: string) {
      let request = supertest(app())
        .post('/_search')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Content-Type', 'application/json');
      if (token) {
        request = request.set('Authorization', `Bearer ${token}`);
      }
      return request.send(JSON.stringify({ realms }));
    }

    test('a session is the requester the realms were cleared for', async function (assert) {
      let { token, iat } = session({
        user: LEE,
        sessionRoom: '!room:localhost',
      });
      let response = await search([OWN, PRIVATE], token);
      assert.strictEqual(response.status, 200);
      assert.deepEqual(response.body, {
        requester: {
          kind: 'user',
          bearer: LEE,
          via: 'session',
          issuedAt: iat,
          limits: {},
        },
        realmList: [OWN],
        grantCandidates: [PRIVATE],
      });
    });

    test('a render session is its user, with realm authority as a limit', async function (assert) {
      let iat = Math.floor(Date.now() / 1000);
      let token = jsonwebtoken.sign(
        {
          user: LEE,
          realm: OWN,
          permissions: ['read'],
          sessionRoom: '',
          realmServerURL: SERVER,
          realmAuthority: true,
          renderSession: { scope: 'owner-read-set' },
          iat,
          exp: iat + 600,
        },
        renderSessionSecret(realmSecretSeed),
      );
      let response = await search([OWN], token);
      assert.strictEqual(response.status, 200);
      assert.deepEqual(response.body.requester, {
        kind: 'user',
        bearer: LEE,
        via: 'session',
        issuedAt: iat,
        limits: { realmAuthority: true },
      });
    });

    test('a request with no credential is an anonymous requester', async function (assert) {
      let response = await search([PUBLIC]);
      assert.strictEqual(response.status, 200);
      assert.deepEqual(response.body, {
        requester: { kind: 'anonymous' },
        realmList: [PUBLIC],
        grantCandidates: [],
      });
    });

    test('a refused request leaves no requester behind it', async function (assert) {
      let { token } = session({ user: LEE, sessionRoom: '!room:localhost' });
      let response = await search([`${SERVER}unknown/`], token);
      assert.strictEqual(response.status, 404);
      assert.notOk('requester' in response.body);
    });
  });
});

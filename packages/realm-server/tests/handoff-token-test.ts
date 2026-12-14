import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import supertest from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  setupDB,
  setupSimpleRealmServerTemplate,
  startSimpleRealmServer,
  closeServer,
  realmSecretSeed,
} from './helpers/index.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { createJWT } from '../utils/jwt.ts';
import { HANDOFF_TOKENS_PER_MINUTE } from '../lib/handoff-tokens.ts';
import { endWindowSessions } from '../lib/secure-session.ts';
import type { RealmHttpServer as Server } from '../server.ts';

const MODULE_SECRET = 'the module secret';
const JAMIE = '@jamie:localhost';
const AVERY = '@avery:localhost';

module(basename(import.meta.filename), function () {
  module('hand-off tokens', function (hooks) {
    let server: Server;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;
    let secureOriginURL = new URL('https://secure.handoff.test/secure');
    let secureOrigin = secureOriginURL.origin;

    let templateDatabase = setupSimpleRealmServerTemplate(hooks);

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        server = await startSimpleRealmServer({
          dbAdapter,
          publisher,
          runner,
          secureOriginURL,
          accountSwitcherEnabled: true,
          matrixModuleSecret: MODULE_SECRET,
        });
        request = supertest(server);
      },
      afterEach: async () => {
        await closeServer(server);
      },
    });

    function mint(authorization: string, origin: string | null = secureOrigin) {
      let req = request
        .post('/_secure-session/handoff-token')
        .set('Authorization', authorization);
      return origin === null ? req : req.set('Origin', origin);
    }

    function redeem(token: string, secret = MODULE_SECRET) {
      return request
        .post('/_handoff-redeem')
        .set('Authorization', `Bearer ${secret}`)
        .set('Content-Type', 'application/json')
        .send({ token });
    }

    async function minted(authorization: string) {
      let response = await mint(authorization);
      if (response.status !== 201) {
        throw new Error(`mint failed: ${response.status} ${response.text}`);
      }
      return response.body.data.attributes as {
        handoffToken: string;
        deviceId: string;
        expiresInMs: number;
      };
    }

    test('a secure session mints a token the module redeems once, for its user and device', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let response = await mint(auth);
      assert.strictEqual(response.status, 201, response.text);
      assert.strictEqual(response.body.data.type, 'handoff-token');
      let { handoffToken, deviceId, expiresInMs } =
        response.body.data.attributes;
      assert.strictEqual(expiresInMs, 2 * 60 * 1000);
      assert.ok(/^[A-Z]{10}$/.test(deviceId), 'a device id the server chose');

      let [stored] = (await dbAdapter.execute(
        `SELECT token_hash FROM handoff_tokens WHERE user_id = $1`,
        { bind: [JAMIE] },
      )) as { token_hash: string }[];
      assert.notStrictEqual(stored.token_hash, handoffToken, 'only a hash');

      let [{ app_device_id }] = (await dbAdapter.execute(
        `SELECT app_device_id FROM secure_sessions WHERE user_id = $1`,
        { bind: [JAMIE] },
      )) as { app_device_id: string }[];
      assert.strictEqual(app_device_id, deviceId, 'the window is bound');

      let first = await redeem(handoffToken);
      assert.strictEqual(first.status, 200, first.text);
      assert.deepEqual(first.body, { user_id: JAMIE, device_id: deviceId });

      let second = await redeem(handoffToken);
      assert.strictEqual(second.status, 403, 'a token signs in once');
    });

    test('redeeming needs the module secret', async function (assert) {
      let { handoffToken } = await minted(
        await secureSessionAuth(dbAdapter, JAMIE),
      );
      let wrong = await redeem(handoffToken, 'not the secret');
      assert.strictEqual(wrong.status, 401);
      let right = await redeem(handoffToken);
      assert.strictEqual(right.status, 200, 'a refused call spends nothing');
    });

    test('an expired or unknown token is refused', async function (assert) {
      let { handoffToken } = await minted(
        await secureSessionAuth(dbAdapter, JAMIE),
      );
      await dbAdapter.execute(
        `UPDATE handoff_tokens SET expires_at = NOW() - interval '1 second'`,
      );
      assert.strictEqual((await redeem(handoffToken)).status, 403);
      assert.strictEqual((await redeem('not-a-token')).status, 403);
    });

    test('minting is answered only for the secure origin and a live secure session', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      assert.strictEqual((await mint(auth, 'https://app.example')).status, 403);
      assert.strictEqual((await mint(auth, null)).status, 403);

      let appSession = `Bearer ${createJWT(
        { user: JAMIE, sessionRoom: 'room' },
        realmSecretSeed,
      )}`;
      let refused = await mint(appSession);
      assert.strictEqual(refused.status, 401, "the app's session can't mint");
      assert.strictEqual(refused.body.errors[0].code, 'signed-out');
    });

    test('a user mints about 20 a minute', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      for (let i = 0; i < HANDOFF_TOKENS_PER_MINUTE; i++) {
        await minted(auth);
      }
      let limited = await mint(auth);
      assert.strictEqual(limited.status, 429);
      assert.strictEqual(limited.body.errors[0].code, 'rate-limited');
      let other = await mint(await secureSessionAuth(dbAdapter, AVERY));
      assert.strictEqual(other.status, 201, 'another user is not limited');
    });

    test('ending the secure session deletes the tokens minted under it', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let { handoffToken } = await minted(auth);
      await endWindowSessions(dbAdapter, JAMIE);
      let [{ count }] = (await dbAdapter.execute(
        `SELECT COUNT(*)::int AS count FROM handoff_tokens WHERE user_id = $1`,
        { bind: [JAMIE] },
      )) as { count: number }[];
      assert.strictEqual(Number(count), 0, 'deleted');
      assert.strictEqual((await redeem(handoffToken)).status, 403);
    });

    test('a token is refused once its secure session ends, even if its row stays', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let { handoffToken } = await minted(auth);
      await dbAdapter.execute(
        `UPDATE secure_sessions
            SET expires_at = NOW() - interval '1 second', app_device_id = NULL
          WHERE user_id = $1`,
        { bind: [JAMIE] },
      );
      assert.strictEqual((await redeem(handoffToken)).status, 403);
    });
  });

  module('hand-off tokens with the account switcher off', function (hooks) {
    let server: Server;
    let dbAdapter: PgAdapter;
    let secureOriginURL = new URL('https://secure.handoff-off.test/secure');

    let templateDatabase = setupSimpleRealmServerTemplate(hooks);

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        server = await startSimpleRealmServer({
          dbAdapter,
          publisher,
          runner,
          secureOriginURL,
          matrixModuleSecret: MODULE_SECRET,
        });
      },
      afterEach: async () => {
        await closeServer(server);
      },
    });

    test('minting answers 404', async function (assert) {
      let response = await supertest(server)
        .post('/_secure-session/handoff-token')
        .set('Authorization', await secureSessionAuth(dbAdapter, JAMIE))
        .set('Origin', secureOriginURL.origin);
      assert.strictEqual(response.status, 404);
    });
  });
});

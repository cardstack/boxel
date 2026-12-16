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

    // The module names the login's user and device beside the token.
    function redeem(
      token: string,
      login: { userId?: string; deviceId?: string; secret?: string } = {},
    ) {
      return request
        .post('/_handoff-redeem')
        .set('Authorization', `Bearer ${login.secret ?? MODULE_SECRET}`)
        .set('Content-Type', 'application/json')
        .send({
          token,
          user_id: login.userId ?? JAMIE,
          device_id: login.deviceId ?? deviceIds.get(token) ?? 'NODEVICE',
        });
    }

    // The device each minted token signs in as, so `redeem` can name it.
    let deviceIds = new Map<string, string>();

    async function minted(authorization: string) {
      let response = await mint(authorization);
      if (response.status !== 201) {
        throw new Error(`mint failed: ${response.status} ${response.text}`);
      }
      let attributes = response.body.data.attributes as {
        handoffToken: string;
        deviceId: string;
        expiresInMs: number;
      };
      deviceIds.set(attributes.handoffToken, attributes.deviceId);
      return attributes;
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

      let first = await redeem(handoffToken, { deviceId });
      assert.strictEqual(first.status, 200, first.text);
      assert.deepEqual(first.body, { user_id: JAMIE, device_id: deviceId });

      let second = await redeem(handoffToken, { deviceId });
      assert.strictEqual(second.status, 403, 'a token signs in once');
    });

    test('redeeming needs the module secret', async function (assert) {
      let { handoffToken } = await minted(
        await secureSessionAuth(dbAdapter, JAMIE),
      );
      let wrong = await redeem(handoffToken, { secret: 'not the secret' });
      assert.strictEqual(wrong.status, 401);
      let right = await redeem(handoffToken);
      assert.strictEqual(right.status, 200, 'a refused call spends nothing');
    });

    test('a login naming another user or device is refused and spends nothing', async function (assert) {
      let { handoffToken, deviceId } = await minted(
        await secureSessionAuth(dbAdapter, JAMIE),
      );
      assert.strictEqual(
        (await redeem(handoffToken, { userId: AVERY })).status,
        403,
        'another user',
      );
      assert.strictEqual(
        (await redeem(handoffToken, { deviceId: 'OTHERDEVICE' })).status,
        403,
        'another device',
      );
      let missing = await request
        .post('/_handoff-redeem')
        .set('Authorization', `Bearer ${MODULE_SECRET}`)
        .set('Content-Type', 'application/json')
        .send({ token: handoffToken });
      assert.strictEqual(missing.status, 400, 'the login must be named');
      let right = await redeem(handoffToken, { deviceId });
      assert.strictEqual(right.status, 200, 'the token is still good');
    });

    test("a window's later hand-off refuses its earlier one", async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let earlier = await minted(auth);
      let later = await minted(auth);
      assert.strictEqual(
        (await redeem(earlier.handoffToken)).status,
        403,
        'the window is no longer bound to the earlier device',
      );
      assert.strictEqual(
        (await redeem(later.handoffToken)).status,
        200,
        'the latest hand-off signs in',
      );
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

    test('simultaneous mints stay within the limit', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let responses = await Promise.all(
        Array.from({ length: HANDOFF_TOKENS_PER_MINUTE + 10 }, () =>
          mint(auth),
        ),
      );
      let admitted = responses.filter((r) => r.status === 201).length;
      assert.strictEqual(admitted, HANDOFF_TOKENS_PER_MINUTE);
      assert.ok(
        responses.every((r) => r.status === 201 || r.status === 429),
        'the rest are rate-limited',
      );
    });

    test('minting sweeps tokens that expired more than a day ago', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let { handoffToken: old } = await minted(auth);
      let { handoffToken: recent } = await minted(auth);
      await dbAdapter.execute(
        `UPDATE handoff_tokens SET expires_at = NOW() - interval '2 days'
          WHERE token_hash = encode(sha256($1::bytea), 'hex')`,
        { bind: [old] },
      );
      await dbAdapter.execute(
        `UPDATE handoff_tokens SET expires_at = NOW() - interval '1 hour'
          WHERE token_hash = encode(sha256($1::bytea), 'hex')`,
        { bind: [recent] },
      );
      await minted(auth);
      let [{ count }] = (await dbAdapter.execute(
        `SELECT COUNT(*)::int AS count FROM handoff_tokens WHERE user_id = $1`,
        { bind: [JAMIE] },
      )) as { count: number }[];
      assert.strictEqual(
        Number(count),
        2,
        'the day-old token is gone; the recent one and the new one stay',
      );
    });

    test('ending the window session bound to an app device deletes its tokens', async function (assert) {
      let auth = await secureSessionAuth(dbAdapter, JAMIE);
      let { handoffToken, deviceId } = await minted(auth);
      let { handoffToken: avery } = await minted(
        await secureSessionAuth(dbAdapter, AVERY),
      );
      await endWindowSessions(dbAdapter, JAMIE, deviceId);
      let rows = (await dbAdapter.execute(
        `SELECT user_id FROM handoff_tokens`,
      )) as { user_id: string }[];
      assert.deepEqual(
        rows.map((r) => r.user_id),
        [AVERY],
        "only that session's tokens are deleted",
      );
      assert.strictEqual(
        (await redeem(handoffToken, { deviceId })).status,
        403,
      );
      assert.strictEqual(
        (await redeem(avery, { userId: AVERY })).status,
        200,
        "another user's token still signs in",
      );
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

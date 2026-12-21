import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createHash, randomBytes, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import type { SuperTest, Test } from 'supertest';
import {
  dbAdapterQuerier,
  param,
  query,
  SupportedMimeType,
  type Querier,
} from '@cardstack/runtime-common';
import { connectSessionSecret } from '@cardstack/runtime-common/connect-session';
import { PostgresChangeJournal, type PgAdapter } from '@cardstack/postgres';
import {
  realmSecretSeed,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { endConnection } from '@cardstack/runtime-common/db-queries/connect-session-queries';
import { endConnectionsForHostURL } from '../lib/boxel-connect.ts';
import {
  connectSite,
  issueConnectCode,
  type ConnectSite,
} from '../lib/connect-sessions.ts';
import { hostURLsLockKey } from '../lib/realm-host-urls.ts';

// Boxel Connect (ADR 052) on one realm that anyone may read. It is served at
// the root of `site.localhost`, its canonical host URL, with Connect on; at
// the root of `alias.localhost`, not canonical; and under `/shop/` on the
// Boxel Space host `space.localhost`.
const REALM = 'http://127.0.0.1:4444/test/';
const OTHER_REALM = 'http://127.0.0.1:4444/other/';
const SITE = 'http://site.localhost';
const OWNER = '@owner:localhost';
const WRITER = '@writer:localhost';

const SECURE_ORIGIN_URL = new URL('https://secure.connect.test/secure');
const SECURE_ORIGIN = SECURE_ORIGIN_URL.origin;

function sha256(text: string) {
  return createHash('sha256').update(text).digest('base64url');
}

function claimsOf(token: string): Record<string, any> {
  return JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  );
}

module(basename(import.meta.filename), function (hooks) {
  let request: SuperTest<Test>;
  let db: PgAdapter;
  let siteHostURLId: string;
  let previousFlag: string | undefined;

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      '*': ['read'],
      [OWNER]: ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
    },
    fileSystem: { 'hello.txt': 'hello' },
    secureOriginURL: SECURE_ORIGIN_URL,
    history: { journal: new PostgresChangeJournal() },
    onRealmSetup: (args) => {
      request = args.request;
      db = args.dbAdapter;
    },
  });

  async function addHostURL(
    host: string,
    pathPrefix: string,
    kind: string,
    canonical: boolean,
  ): Promise<string> {
    let [realm] = (await query(db, [
      `SELECT id FROM realm_registry WHERE url =`,
      param(REALM),
    ])) as { id: string }[];
    let realmId =
      realm?.id ??
      (
        (await query(db, [
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
          param(REALM),
          `, 'source', 'test/connect', 'owner') RETURNING id`,
        ])) as { id: string }[]
      )[0].id;
    let [row] = (await query(db, [
      `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by, connect_enabled) VALUES (`,
      param(realmId),
      `,`,
      param(kind),
      `,`,
      param(host),
      `,`,
      param(pathPrefix),
      `,`,
      param(canonical),
      `,`,
      param(OWNER),
      `, true) RETURNING id`,
    ])) as { id: string }[];
    return row.id;
  }

  hooks.beforeEach(async function () {
    previousFlag = process.env.BOXEL_CONNECT_ENABLED;
    process.env.BOXEL_CONNECT_ENABLED = 'true';
    siteHostURLId = await addHostURL('site.localhost', '/', 'site-name', true);
    // Turns the realm's history recording on, so a write's author is kept.
    await query(db, [
      `INSERT INTO realm_history_state (realm_id, enabled)`,
      `SELECT id, true FROM realm_registry WHERE url =`,
      param(REALM),
      `ON CONFLICT (realm_id) DO UPDATE SET enabled = true`,
    ]);
    await addHostURL('alias.localhost', '/', 'custom-domain', false);
    await addHostURL('space.localhost', '/shop/', 'boxel-space', false);
  });

  hooks.afterEach(function () {
    if (previousFlag === undefined) {
      delete process.env.BOXEL_CONNECT_ENABLED;
    } else {
      process.env.BOXEL_CONNECT_ENABLED = previousFlag;
    }
  });

  async function preview(user: string, site: string) {
    return await request
      .post('/_connect-preview')
      .set('Authorization', await secureSessionAuth(db, user))
      .set('Origin', SECURE_ORIGIN)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ site }));
  }

  async function issueCode(
    user: string,
    {
      site = `${SITE}/attendance/today`,
      nonce = 'nonce',
      allowed = true,
    }: { site?: string; nonce?: string; allowed?: boolean } = {},
  ) {
    return await request
      .post('/_connect-code')
      .set('Authorization', await secureSessionAuth(db, user))
      .set('Origin', SECURE_ORIGIN)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          site,
          deviceId: 'device-1',
          deviceLabel: 'Test browser',
          nonceHash: sha256(nonce),
          allowed,
        }),
      );
  }

  function exchange(code: string, nonce: string, origin = SITE) {
    return request
      .post('/test/_connect-session')
      .set('Origin', origin)
      .set('Accept', SupportedMimeType.JSON)
      .set('Content-Type', SupportedMimeType.JSON)
      .send(JSON.stringify({ code, nonce }));
  }

  async function connect(user = WRITER) {
    let nonce = randomBytes(32).toString('base64url');
    let issued = await issueCode(user, { nonce });
    if (issued.status !== 200) {
      throw new Error(`code failed: ${issued.status} ${issued.text}`);
    }
    let exchanged = await exchange(issued.body.code, nonce);
    if (exchanged.status !== 201) {
      throw new Error(`exchange failed: ${exchanged.status} ${exchanged.text}`);
    }
    return exchanged.body as {
      token: string;
      realm: string;
      user: string;
      expiresAt: string;
    };
  }

  function read(token: string) {
    return request
      .get('/test/hello.txt')
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', `Bearer ${token}`);
  }

  function write(token: string, assumeUser?: string) {
    let pending = request
      .post('/test/written.txt')
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain')
      .set('Authorization', `Bearer ${token}`);
    if (assumeUser) {
      pending = pending.set('X-Boxel-Assume-User', assumeUser);
    }
    return pending.send('written by a connected visitor');
  }

  function disconnect(token: string) {
    return request
      .delete('/test/_connect-session')
      .set('Accept', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${token}`);
  }

  function renew(token: string) {
    return request
      .post('/test/_connect-session/renew')
      .set('Accept', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${token}`);
  }

  async function connectionRow(token: string) {
    let [row] = (await query(db, [
      `SELECT ended_at, ended_reason, current_jti, last_renewed_at FROM realm_connections WHERE id =`,
      param(claimsOf(token).connection),
    ])) as {
      ended_at: unknown;
      ended_reason: string | null;
      current_jti: string;
      last_renewed_at: unknown;
    }[];
    return row;
  }

  function assertDead(
    assert: Assert,
    response: { status: number; body: any; text: string },
    connectStatus: string,
    message: string,
  ) {
    assert.strictEqual(response.status, 401, `${message}: ${response.text}`);
    assert.strictEqual(
      response.body.errors?.[0]?.code,
      'connect-session-dead',
      message,
    );
    assert.strictEqual(
      response.body.errors?.[0]?.meta?.connectStatus,
      connectStatus,
      message,
    );
  }

  function forgedSession(
    claims: Partial<Record<string, unknown>>,
    { iat = Math.floor(Date.now() / 1000), lifetime = 3600 } = {},
  ) {
    return jwt.sign(
      {
        user: WRITER,
        realm: REALM,
        connection: randomUUID(),
        jti: randomUUID(),
        iat,
        exp: iat + lifetime,
        ...claims,
      },
      connectSessionSecret(realmSecretSeed),
    );
  }

  module('consent on the realm server', function () {
    test('the preview names the site and the one workspace it reaches', async function (assert) {
      let response = await preview(WRITER, `${SITE}/attendance`);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.origin, SITE);
      assert.strictEqual(response.body.workspaces.length, 1);
      assert.strictEqual(response.body.workspaces[0].url, REALM);
      assert.strictEqual(response.body.workspaces[0].permission, 'write');
    });

    test('a site that may not be connected on gets no code', async function (assert) {
      for (let [site, code] of [
        ['http://nowhere.localhost/', 'unknown-site'],
        ['http://alias.localhost/', 'not-canonical'],
        ['http://space.localhost/shop/page', 'not-whole-origin'],
      ]) {
        let response = await issueCode(WRITER, { site });
        assert.strictEqual(response.status, 403, `${site}: ${response.text}`);
        assert.strictEqual(response.body.errors[0].code, code, site);
      }
      await query(db, [
        `UPDATE realm_host_urls SET connect_enabled = false WHERE id =`,
        param(siteHostURLId),
      ]);
      let off = await issueCode(WRITER);
      assert.strictEqual(off.status, 403, off.text);
      assert.strictEqual(off.body.errors[0].code, 'connect-off');

      let [{ count }] = (await query(db, [
        `SELECT COUNT(*)::int AS count FROM realm_connections`,
      ])) as { count: number }[];
      assert.strictEqual(count, 0, 'no connection was recorded');
    });

    test('a connection issued while the switch is being turned off leaves no live row', async function (assert) {
      let found = await connectSite(db, new URL(`${SITE}/`));
      assert.true('ok' in found, 'the site is connectable');
      let site = (found as { ok: ConnectSite }).ok;
      let issued: Promise<string | undefined> | undefined;
      let settled = false;
      // Turning the switch off holds the realm's host-URL lock until it
      // commits. A device that connects meanwhile waits for it, then sees the
      // switch off.
      await db.withWriteLock(hostURLsLockKey(site.realmId), async (tx) => {
        issued = issueConnectCode(db, {
          user: WRITER,
          site,
          deviceId: 'device',
          nonceHash: 'nonce',
          allowed: true,
        }).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.false(settled, 'issuing waits for the switch change');
        let q: Querier = tx ?? dbAdapterQuerier(db);
        await endConnectionsForHostURL(q, site.hostURLId, 'switch-off');
        await q([
          `UPDATE realm_host_urls SET connect_enabled = false WHERE id =`,
          param(site.hostURLId),
        ]);
      });
      assert.strictEqual(await issued, 'connect-off', 'no code is issued');
      let [{ count }] = (await query(db, [
        `SELECT COUNT(*)::int AS count FROM realm_connections WHERE ended_at IS NULL`,
      ])) as { count: number }[];
      assert.strictEqual(count, 0, 'no live connection survives');
    });

    test('with Connect off for the server, the routes are not there', async function (assert) {
      process.env.BOXEL_CONNECT_ENABLED = 'false';
      assert.strictEqual((await issueCode(WRITER)).status, 404);
      assert.strictEqual(
        (await preview(WRITER, `${SITE}/`)).status,
        404,
        'nor the preview',
      );
    });

    test('only the secure window, from the secure origin, gets a code', async function (assert) {
      let elsewhere = await request
        .post('/_connect-code')
        .set('Authorization', await secureSessionAuth(db, WRITER))
        .set('Origin', SITE)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ site: SITE, deviceId: 'd', nonceHash: 'n' }));
      assert.strictEqual(elsewhere.status, 403, 'not from another origin');
      let cli = await request
        .post('/_connect-code')
        .set(
          'Authorization',
          await secureSessionAuth(db, WRITER, { client: 'cli' }),
        )
        .set('Origin', SECURE_ORIGIN)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ site: SITE, deviceId: 'd', nonceHash: 'n' }));
      assert.strictEqual(cli.status, 403, "not with the CLI's session");
      let nobody = await request
        .post('/_connect-code')
        .set('Origin', SECURE_ORIGIN)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ site: SITE, deviceId: 'd', nonceHash: 'n' }));
      assert.strictEqual(nobody.status, 401, 'not with no credential');
    });
  });

  module('remembered consent', function () {
    async function consentRow(user: string, origin = SITE, realm = REALM) {
      let [row] = (await query(db, [
        `SELECT consented_at, cleared_at FROM realm_connect_consents WHERE user_id =`,
        param(user),
        `AND origin =`,
        param(origin),
        `AND realm_url =`,
        param(realm),
      ])) as { consented_at: unknown; cleared_at: unknown }[];
      return row;
    }

    async function remembered(
      assert: Assert,
      user: string,
      site = `${SITE}/attendance`,
    ) {
      let response = await preview(user, site);
      assert.strictEqual(response.status, 200, response.text);
      return response.body.remembered;
    }
    test('the first connect asks for consent, and allowing is remembered', async function (assert) {
      assert.false(await remembered(assert, WRITER), 'nothing remembered yet');
      assert.strictEqual(await consentRow(WRITER), undefined, 'no row yet');
      let refused = await issueCode(WRITER, { allowed: false });
      assert.strictEqual(refused.status, 403, refused.text);
      assert.strictEqual(refused.body.errors[0].code, 'consent-required');
      assert.strictEqual(await consentRow(WRITER), undefined, 'still no row');

      await connect();
      let row = await consentRow(WRITER);
      assert.notStrictEqual(row, undefined, 'allowing wrote a row');
      assert.strictEqual(row.cleared_at, null);
      assert.true(await remembered(assert, WRITER), 'now remembered');
    });

    test('a remembered consent gets a code without allowing again, and a code works as any other', async function (assert) {
      await connect();
      let nonce = 'again';
      let issued = await issueCode(WRITER, { nonce, allowed: false });
      assert.strictEqual(issued.status, 200, issued.text);
      let exchanged = await exchange(issued.body.code, nonce);
      assert.strictEqual(exchanged.status, 201, exchanged.text);
      assert.strictEqual((await read(exchanged.body.token)).status, 200);
      assert.strictEqual(
        (await exchange(issued.body.code, nonce)).status,
        400,
        'the code is still single-use',
      );
    });

    test('consent is for one visitor, one site and one workspace', async function (assert) {
      await connect(WRITER);
      assert.false(await remembered(assert, OWNER), 'another visitor is asked');
      let other = await issueCode(OWNER, { allowed: false });
      assert.strictEqual(other.status, 403, other.text);
      assert.strictEqual(other.body.errors[0].code, 'consent-required');

      // The same visitor's consent names its site and its workspace: a row
      // for another site or another workspace doesn't cover this one.
      await query(db, [
        `UPDATE realm_connect_consents SET origin = 'http://elsewhere.localhost' WHERE user_id =`,
        param(WRITER),
      ]);
      assert.false(await remembered(assert, WRITER), 'another site is asked');
      await query(db, [
        `UPDATE realm_connect_consents SET origin =`,
        param(SITE),
        `, realm_url =`,
        param(OTHER_REALM),
        `WHERE user_id =`,
        param(WRITER),
      ]);
      assert.false(
        await remembered(assert, WRITER),
        'another workspace is asked',
      );
      let refused = await issueCode(WRITER, { allowed: false });
      assert.strictEqual(refused.status, 403, refused.text);
    });

    test('Disconnect clears the consent, and allowing again restores it', async function (assert) {
      let { token } = await connect();
      assert.strictEqual((await disconnect(token)).status, 204);
      let row = await consentRow(WRITER);
      assert.notStrictEqual(row.cleared_at, null, 'the row is cleared');
      assert.false(await remembered(assert, WRITER), 'asked again');
      let refused = await issueCode(WRITER, { allowed: false });
      assert.strictEqual(refused.status, 403, refused.text);

      await connect();
      assert.strictEqual((await consentRow(WRITER)).cleared_at, null);
      assert.true(await remembered(assert, WRITER), 'remembered again');
    });

    test('a reused session clears the consent', async function (assert) {
      let first = await connect();
      let second = await renew(first.token);
      assert.strictEqual(second.status, 200);
      assert.strictEqual(
        (await consentRow(WRITER)).cleared_at,
        null,
        'a renewal leaves the consent standing',
      );
      await query(db, [
        `UPDATE realm_connections SET previous_jti_rotated_at = now() - interval '1 minute' WHERE id =`,
        param(claimsOf(first.token).connection),
      ]);
      assertDead(assert, await renew(first.token), 'signed-out', 'a copy');
      assert.notStrictEqual(
        (await consentRow(WRITER)).cleared_at,
        null,
        'the copy clears the consent',
      );
      assert.false(await remembered(assert, WRITER), 'asked again');
    });

    test('a code asked for on a standing consent that a Disconnect clears meanwhile is refused', async function (assert) {
      await connect();
      let found = await connectSite(db, new URL(`${SITE}/`));
      let site = (found as { ok: ConnectSite }).ok;
      let issued: Promise<string> | undefined;
      // Holds the lock issuing takes, and clears the consent before letting
      // it go, as a Disconnect landing between the preview and the code does.
      await db.withWriteLock(hostURLsLockKey(site.realmId), async (tx) => {
        issued = issueConnectCode(db, {
          user: WRITER,
          site,
          deviceId: 'second-device',
          nonceHash: 'nonce',
          allowed: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        let q: Querier = tx ?? dbAdapterQuerier(db);
        await q([
          `UPDATE realm_connect_consents SET cleared_at = now() WHERE user_id =`,
          param(WRITER),
        ]);
      });
      assert.strictEqual(await issued, 'consent-required');
      let [{ count }] = (await query(db, [
        `SELECT COUNT(*)::int AS count FROM realm_connections WHERE device_id = 'second-device'`,
      ])) as { count: number }[];
      assert.strictEqual(count, 0, 'no connection is written');
    });

    test('a Disconnect landing while a code is being issued for the same device does not deadlock', async function (assert) {
      let { token } = await connect();
      let connection = claimsOf(token).connection;
      let found = await connectSite(db, new URL(`${SITE}/`));
      let site = (found as { ok: ConnectSite }).ok;
      let ended: Promise<boolean> | undefined;
      // Issuing a code locks the standing consent and then writes the
      // device's connection row. This holds the first and waits, with the
      // Disconnect already running, before writing the second.
      await db.withWriteLock(hostURLsLockKey(site.realmId), async (tx) => {
        let q: Querier = tx ?? dbAdapterQuerier(db);
        await q([
          `SELECT 1 FROM realm_connect_consents WHERE user_id =`,
          param(WRITER),
          `AND cleared_at IS NULL FOR UPDATE`,
        ]);
        ended = endConnection(db, {
          connection,
          user: WRITER,
          realmURL: REALM,
          reason: 'disconnected',
        });
        ended.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await q([
          `UPDATE realm_connections SET device_label = 'Renamed' WHERE id =`,
          param(connection),
        ]);
      });
      assert.true(await ended, 'the Disconnect ended the connection');
      let row = await connectionRow(token);
      assert.strictEqual(row.ended_reason, 'disconnected');
      assert.notStrictEqual(
        (await consentRow(WRITER)).cleared_at,
        null,
        'and cleared the consent',
      );
    });

    test('removing the host URL keeps its cleared consents', async function (assert) {
      await connect();
      let found = await connectSite(db, new URL(`${SITE}/`));
      let site = (found as { ok: ConnectSite }).ok;
      await db.withWriteLock(hostURLsLockKey(site.realmId), async (tx) => {
        let q: Querier = tx ?? dbAdapterQuerier(db);
        await endConnectionsForHostURL(q, site.hostURLId, 'unmounted');
        await q([
          `DELETE FROM realm_host_urls WHERE id =`,
          param(site.hostURLId),
        ]);
      });
      let row = await consentRow(WRITER);
      assert.ok(row, 'the consent is kept');
      assert.notStrictEqual(row.cleared_at, null, 'and cleared');
    });

    test('turning Connect off clears the consent, so turning it back on asks again', async function (assert) {
      await connect();
      let found = await connectSite(db, new URL(`${SITE}/`));
      let site = (found as { ok: ConnectSite }).ok;
      await db.withWriteLock(hostURLsLockKey(site.realmId), async (tx) => {
        let q: Querier = tx ?? dbAdapterQuerier(db);
        await endConnectionsForHostURL(q, site.hostURLId, 'switch-off');
      });
      assert.false(await remembered(assert, WRITER), 'asked again');
    });

    test('a connection that ran out of renewals is signed in again without consent', async function (assert) {
      let { token } = await connect();
      let connection = claimsOf(token).connection;
      await query(db, [
        `UPDATE realm_connections SET last_signed_in_at = now() - interval '31 days' WHERE id =`,
        param(connection),
      ]);
      assertDead(assert, await renew(token), 'sign-in-again', 'day 31');
      assert.strictEqual(
        (await consentRow(WRITER)).cleared_at,
        null,
        'the consent stands',
      );
      assert.true(await remembered(assert, WRITER), 'remembered');
      let nonce = 'back';
      let issued = await issueCode(WRITER, { nonce, allowed: false });
      assert.strictEqual(issued.status, 200, issued.text);
      let exchanged = await exchange(issued.body.code, nonce);
      assert.strictEqual(exchanged.status, 201, exchanged.text);
      assert.strictEqual((await read(exchanged.body.token)).status, 200);
    });
  });

  module('exchanging a code at the realm', function () {
    test('the session it mints writes in the realm as the visitor', async function (assert) {
      let issued = await issueCode(WRITER, { nonce: 'n1' });
      assert.strictEqual(issued.status, 200, issued.text);
      assert.strictEqual(
        issued.body.returnURL,
        `${SITE}/_boxel-connect/return#code=${issued.body.code}`,
      );
      let exchanged = await exchange(issued.body.code, 'n1');
      assert.strictEqual(exchanged.status, 201, exchanged.text);
      let { token, realm, user, expiresAt } = exchanged.body;
      assert.strictEqual(realm, REALM);
      assert.strictEqual(user, WRITER);
      let claims = claimsOf(token);
      assert.deepEqual(Object.keys(claims).sort(), [
        'connection',
        'exp',
        'iat',
        'jti',
        'realm',
        'user',
      ]);
      assert.strictEqual(claims.exp - claims.iat, 3600, 'lives an hour');
      assert.strictEqual(Date.parse(expiresAt), claims.exp * 1000);

      let [row] = (await query(db, [
        `SELECT user_id, realm_url, device_id, device_label, current_jti FROM realm_connections WHERE id =`,
        param(claims.connection),
      ])) as Record<string, unknown>[];
      assert.strictEqual(row.user_id, WRITER);
      assert.strictEqual(row.realm_url, REALM);
      assert.strictEqual(row.device_id, 'device-1');
      assert.strictEqual(row.device_label, 'Test browser');
      assert.strictEqual(row.current_jti, claims.jti);

      let written = await write(token);
      assert.strictEqual(written.status, 204, written.text);
      let events = (await query(db, [
        `SELECT author FROM realm_change_events WHERE realm_url =`,
        param(REALM),
        `AND changes::text LIKE '%written.txt%'`,
      ])) as { author: string }[];
      assert.deepEqual(
        events.map((e) => e.author),
        [WRITER],
        'the write is recorded under the visitor',
      );
    });

    test('a code is used once, by the origin and nonce it was issued for, within a minute', async function (assert) {
      let reused = await issueCode(WRITER, { nonce: 'n' });
      assert.strictEqual((await exchange(reused.body.code, 'n')).status, 201);
      assert.strictEqual(
        (await exchange(reused.body.code, 'n')).status,
        400,
        'not twice',
      );

      let wrongOrigin = await issueCode(WRITER, { nonce: 'n' });
      assert.strictEqual(
        (await exchange(wrongOrigin.body.code, 'n', 'http://evil.localhost'))
          .status,
        400,
        'not from another origin',
      );
      assert.strictEqual(
        (await exchange(wrongOrigin.body.code, 'n')).status,
        400,
        'and a refused attempt spends it',
      );

      let wrongNonce = await issueCode(WRITER, { nonce: 'n' });
      assert.strictEqual(
        (await exchange(wrongNonce.body.code, 'other')).status,
        400,
        'not with another nonce',
      );

      let expired = await issueCode(WRITER, { nonce: 'n' });
      await query(db, [
        `UPDATE realm_connect_codes SET expires_at = now() - interval '1 second' WHERE used_at IS NULL`,
      ]);
      assert.strictEqual(
        (await exchange(expired.body.code, 'n')).status,
        400,
        'not once it expired',
      );
    });

    test('reconnecting on the same device keeps one row, and only the newest session works', async function (assert) {
      let first = await connect();
      let second = await connect();
      assert.strictEqual(
        claimsOf(first.token).connection,
        claimsOf(second.token).connection,
      );
      assert.strictEqual((await read(second.token)).status, 200);
      assertDead(assert, await read(first.token), 'signed-out', 'old jti');
    });
  });

  module('a connect session in the realm', function () {
    test('a session for another realm is refused', async function (assert) {
      let { token } = await connect();
      let claims = claimsOf(token);
      let forged = forgedSession({
        realm: OTHER_REALM,
        connection: claims.connection,
        jti: claims.jti,
      });
      assertDead(assert, await read(forged), 'signed-out', 'other realm');
    });

    test('an ended connection is signed out, and an expired session must sign in again, even on a public realm', async function (assert) {
      let { token } = await connect();
      let claims = claimsOf(token);
      let now = Math.floor(Date.now() / 1000);
      let expired = forgedSession(
        { connection: claims.connection, jti: claims.jti },
        { iat: now - 4000, lifetime: 3600 },
      );
      assertDead(assert, await read(expired), 'sign-in-again', 'expired');

      let ended = await disconnect(token);
      assert.strictEqual(ended.status, 204, ended.text);
      let [row] = (await query(db, [
        `SELECT ended_at, ended_reason FROM realm_connections WHERE id =`,
        param(claims.connection),
      ])) as { ended_at: unknown; ended_reason: string }[];
      assert.notStrictEqual(row.ended_at, null, 'the row ended');
      assert.strictEqual(row.ended_reason, 'disconnected');
      assertDead(assert, await read(token), 'signed-out', 'ended');
    });

    test('an expired session is signed out unless it merely expired', async function (assert) {
      let { token } = await connect();
      let claims = claimsOf(token);
      let expire = (overrides: Partial<Record<string, unknown>> = {}) =>
        forgedSession(
          { connection: claims.connection, jti: claims.jti, ...overrides },
          { iat: Math.floor(Date.now() / 1000) - 4000 },
        );
      assertDead(
        assert,
        await read(expire({ jti: 'not-the-current-one' })),
        'signed-out',
        'expired and replaced',
      );
      assertDead(
        assert,
        await read(
          jwt.sign(
            {
              user: WRITER,
              realm: REALM,
              connection: claims.connection,
              jti: claims.jti,
              iat: Math.floor(Date.now() / 1000) - 4000,
              exp: Math.floor(Date.now() / 1000) - 400,
            },
            'not the realm secret',
          ),
        ),
        'signed-out',
        'expired and forged',
      );
      assertDead(assert, await read(expire()), 'sign-in-again', 'only expired');

      await query(db, [
        `UPDATE realm_host_urls SET connect_enabled = false WHERE id =`,
        param(siteHostURLId),
      ]);
      assertDead(
        assert,
        await read(expire()),
        'signed-out',
        'expired, host URL off',
      );
      await query(db, [
        `UPDATE realm_host_urls SET connect_enabled = true WHERE id =`,
        param(siteHostURLId),
      ]);
      assertDead(assert, await read(expire()), 'sign-in-again', 'on again');

      assert.strictEqual((await disconnect(token)).status, 204);
      assertDead(
        assert,
        await read(expire()),
        'signed-out',
        'expired, disconnected',
      );
    });

    test('an expired session still disconnects', async function (assert) {
      let { token } = await connect();
      let claims = claimsOf(token);
      let expired = forgedSession(
        { connection: claims.connection, jti: claims.jti },
        { iat: Math.floor(Date.now() / 1000) - 4000 },
      );
      assert.strictEqual((await disconnect(expired)).status, 204);
      assertDead(assert, await read(token), 'signed-out', 'ended');
    });

    test('turning Connect off for the host URL, or the server, signs it out', async function (assert) {
      let { token } = await connect();
      assert.strictEqual((await read(token)).status, 200);
      process.env.BOXEL_CONNECT_ENABLED = 'false';
      assertDead(assert, await read(token), 'signed-out', 'server off');
      process.env.BOXEL_CONNECT_ENABLED = 'true';
      await endConnectionsForHostURL(
        (expression) => query(db, expression),
        siteHostURLId,
        'switch-off',
      );
      assertDead(assert, await read(token), 'signed-out', 'host URL off');
    });

    test('it is accepted as a bare token too', async function (assert) {
      let { token } = await connect();
      let written = await request
        .post('/test/written.txt')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Content-Type', 'text/plain')
        .set('Authorization', token)
        .send('written with a bare token');
      assert.strictEqual(written.status, 204, written.text);
      assert.strictEqual(
        (
          await request
            .delete('/test/_connect-session')
            .set('Accept', SupportedMimeType.JSON)
            .set('Authorization', token)
        ).status,
        204,
        'and disconnects with one',
      );
    });

    test('it may not assume another user', async function (assert) {
      let { token } = await connect();
      let response = await write(token, OWNER);
      assert.strictEqual(response.status, 403, response.text);
    });
  });

  module('renewal', function () {
    test('a renewed session works, and the one it replaced stops', async function (assert) {
      let first = await connect();
      let renewed = await renew(first.token);
      assert.strictEqual(renewed.status, 200, renewed.text);
      assert.notStrictEqual(renewed.body.token, first.token);
      assert.strictEqual(renewed.body.user, WRITER);
      assert.strictEqual(renewed.body.realm, REALM);
      assert.strictEqual(
        claimsOf(renewed.body.token).connection,
        claimsOf(first.token).connection,
        'the same connection',
      );
      assert.strictEqual((await read(renewed.body.token)).status, 200);
      assert.strictEqual(
        (await write(renewed.body.token)).status,
        204,
        'it still writes as the visitor',
      );
      assertDead(assert, await read(first.token), 'signed-out', 'replaced');
      let row = await connectionRow(first.token);
      assert.strictEqual(row.ended_at, null, 'the connection is live');
      assert.notStrictEqual(row.last_renewed_at, null);
    });

    test('a session that expired less than a day ago renews, and one that expired longer ago must sign in again', async function (assert) {
      let { token } = await connect();
      let claims = claimsOf(token);
      let now = Math.floor(Date.now() / 1000);
      let expired = (hoursAgo: number) =>
        forgedSession(
          { connection: claims.connection, jti: claims.jti },
          { iat: now - hoursAgo * 3600 - 3600, lifetime: 3600 },
        );
      assertDead(
        assert,
        await renew(expired(25)),
        'sign-in-again',
        'expired 25 hours ago',
      );
      let renewed = await renew(expired(10));
      assert.strictEqual(renewed.status, 200, renewed.text);
      assert.strictEqual((await read(renewed.body.token)).status, 200);
    });

    test('presenting a session that was already renewed ends the connection', async function (assert) {
      let first = await connect();
      let second = await renew(first.token);
      assert.strictEqual(second.status, 200, second.text);
      // Past the grace, and the real site has renewed again.
      await query(db, [
        `UPDATE realm_connections SET previous_jti_rotated_at = now() - interval '1 minute' WHERE id =`,
        param(claimsOf(first.token).connection),
      ]);
      assertDead(
        assert,
        await renew(first.token),
        'signed-out',
        'a copy was used',
      );
      let row = await connectionRow(first.token);
      assert.notStrictEqual(row.ended_at, null, 'the connection ended');
      assert.strictEqual(row.ended_reason, 'reused');
      assertDead(
        assert,
        await read(second.body.token),
        'signed-out',
        'the real site is signed out too',
      );
      assertDead(
        assert,
        await renew(second.body.token),
        'signed-out',
        'and cannot renew',
      );
    });

    test('a session renewed again after its successor was renewed ends the connection even within the grace', async function (assert) {
      let first = await connect();
      let second = await renew(first.token);
      let third = await renew(second.body.token);
      assert.strictEqual(third.status, 200, third.text);
      assertDead(
        assert,
        await renew(first.token),
        'signed-out',
        'two renewals back',
      );
      assert.notStrictEqual((await connectionRow(first.token)).ended_at, null);
    });

    test('a racing tab presenting the replaced session within the grace gets the same successor', async function (assert) {
      let first = await connect();
      let winner = await renew(first.token);
      let racer = await renew(first.token);
      assert.strictEqual(racer.status, 200, racer.text);
      assert.strictEqual(
        claimsOf(racer.body.token).jti,
        claimsOf(winner.body.token).jti,
        'the same successor',
      );
      assert.strictEqual((await read(racer.body.token)).status, 200);
      assert.strictEqual((await read(winner.body.token)).status, 200);
      assert.strictEqual(
        (await connectionRow(first.token)).ended_at,
        null,
        'the connection is live',
      );
    });

    test('renewal is refused with sign-in-again 30 days after the visitor signed in, and allowed before', async function (assert) {
      let { token } = await connect();
      let connection = claimsOf(token).connection;
      await query(db, [
        `UPDATE realm_connections SET last_signed_in_at = now() - interval '29 days' WHERE id =`,
        param(connection),
      ]);
      let renewed = await renew(token);
      assert.strictEqual(renewed.status, 200, renewed.text);
      await query(db, [
        `UPDATE realm_connections SET last_signed_in_at = now() - interval '31 days' WHERE id =`,
        param(connection),
      ]);
      assertDead(
        assert,
        await renew(renewed.body.token),
        'sign-in-again',
        'day 31',
      );
      assert.strictEqual(
        (await connectionRow(token)).ended_at,
        null,
        'the row is not ended by it',
      );
    });

    test('signing in again starts the 30 days over', async function (assert) {
      let first = await connect();
      let connection = claimsOf(first.token).connection;
      await query(db, [
        `UPDATE realm_connections SET last_signed_in_at = now() - interval '31 days' WHERE id =`,
        param(connection),
      ]);
      assertDead(assert, await renew(first.token), 'sign-in-again', 'day 31');
      let again = await connect();
      assert.strictEqual(claimsOf(again.token).connection, connection);
      assert.strictEqual((await renew(again.token)).status, 200);
    });

    test('Disconnect, a revocation, or Connect off stops renewal at once', async function (assert) {
      let one = await connect();
      assert.strictEqual((await disconnect(one.token)).status, 204);
      assertDead(assert, await renew(one.token), 'signed-out', 'disconnected');

      let two = await connect();
      await query(db, [
        `UPDATE realm_host_urls SET connect_enabled = false WHERE id =`,
        param(siteHostURLId),
      ]);
      assertDead(assert, await renew(two.token), 'signed-out', 'host URL off');
      await query(db, [
        `UPDATE realm_host_urls SET connect_enabled = true WHERE id =`,
        param(siteHostURLId),
      ]);
      process.env.BOXEL_CONNECT_ENABLED = 'false';
      assert.strictEqual((await renew(two.token)).status, 404, 'server off');
      process.env.BOXEL_CONNECT_ENABLED = 'true';
    });

    test('a session minted before the visitor’s sessions were revoked cannot renew', async function (assert) {
      let { token } = await connect();
      await query(db, [
        `INSERT INTO users (matrix_user_id, sessions_revoked_at) VALUES (`,
        param(WRITER),
        `, EXTRACT(EPOCH FROM now())::bigint + 60)`,
        `ON CONFLICT (matrix_user_id) DO UPDATE SET sessions_revoked_at = EXCLUDED.sessions_revoked_at`,
      ]);
      assertDead(assert, await renew(token), 'signed-out', 'revoked');
      assert.strictEqual((await connectionRow(token)).ended_at, null);
    });

    test('only a genuine connect session renews', async function (assert) {
      let { token } = await connect();
      let claims = claimsOf(token);
      assertDead(
        assert,
        await request
          .post('/test/_connect-session/renew')
          .set('Accept', SupportedMimeType.JSON),
        'signed-out',
        'no session',
      );
      assertDead(
        assert,
        await renew(
          jwt.sign(
            {
              user: WRITER,
              realm: REALM,
              connection: claims.connection,
              jti: claims.jti,
            },
            'not the realm secret',
            { expiresIn: 3600 },
          ),
        ),
        'signed-out',
        'forged',
      );
      assertDead(
        assert,
        await renew(
          forgedSession({
            realm: OTHER_REALM,
            connection: claims.connection,
            jti: claims.jti,
          }),
        ),
        'signed-out',
        'another realm',
      );
      assert.strictEqual((await read(token)).status, 200, 'untouched');
    });
  });

  module('the site', function () {
    test('its return page is the host app, not a realm route', async function (assert) {
      let response = await request
        .get('/_boxel-connect/return')
        .set('Host', 'site.localhost')
        .set('Accept', 'text/html');
      assert.strictEqual(response.status, 200, response.text.slice(0, 500));
      assert.true(
        (response.headers['content-type'] ?? '').startsWith('text/html'),
        'it is a page',
      );
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      assert.true(/<title>Boxel<\/title>/.test(response.text), 'the app');
    });
  });

  module('the realm server', function () {
    test('refuses a connect session on every route', async function (assert) {
      let { token } = await connect();
      let user = await request
        .get('/_user')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(user.status, 401, `_user: ${user.text}`);

      let forward = await request
        .post('/_request-forward')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`)
        .send({ url: 'https://openrouter.ai/api/v1/models', method: 'GET' });
      assert.strictEqual(
        forward.status,
        401,
        `_request-forward: ${forward.text}`,
      );

      let search = await request
        .post('/_federated-search')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`)
        .send(JSON.stringify({ realms: [REALM] }));
      assert.strictEqual(
        search.status,
        401,
        `_federated-search: ${search.text}`,
      );

      let again = await request
        .post('/_connect-code')
        .set('Authorization', `Bearer ${token}`)
        .set('Origin', SECURE_ORIGIN)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ site: SITE, deviceId: 'd', nonceHash: 'n' }));
      assert.strictEqual(again.status, 401, 'nor the consent routes');
    });
  });
});

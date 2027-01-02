import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import sinon from 'sinon';
import type { SuperTest, Test } from 'supertest';
import { rri, SupportedMimeType } from '@cardstack/runtime-common';
import type { Realm } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import {
  createAutomationRunToken,
  createJWT,
  setupPermissionedRealmCached,
} from '../helpers/index.ts';

// The rows every request carries: see `Realm#createRequestContext`. A realm
// anyone may read is where keeping them all shows, and where it could cost.

const WRITER = '@writer:localhost';
const READER = '@reader:localhost';
const realmURL = new URL('http://127.0.0.1:4444/rows/');

const NOTE = {
  data: {
    type: 'card' as const,
    attributes: { cardInfo: { name: 'A note' } },
    meta: {
      adoptsFrom: { module: rri('@cardstack/base/card-api'), name: 'CardDef' },
    },
  },
};

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let realm: Realm;
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;

  setupPermissionedRealmCached(hooks, {
    realmURL,
    // Public, with a `users` row too: honouring that row costs an account
    // lookup, so a read that resolves a user's own rows is one that pays.
    permissions: {
      '*': ['read'],
      users: ['read'],
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
    },
    fileSystem: { 'note.json': NOTE },
    onRealmSetup(args) {
      realm = args.testRealm;
      request = args.request;
      dbAdapter = args.dbAdapter;
    },
  });

  hooks.beforeEach(async function () {
    await realm.indexing();
  });

  // `_capabilities` is judged as a read, and answers each pair by asking the
  // permission check again about a write of the realm.
  async function askedAboutAWrite(session?: string) {
    let req = request
      .post(`${realmURL.pathname}_capabilities`)
      .set('Accept', SupportedMimeType.JSON)
      .set('Content-Type', SupportedMimeType.JSON);
    if (session) {
      req = req.set('Authorization', `Bearer ${session}`);
    }
    let response = await req.send({
      checks: [{ target: `${realmURL.href}note`, operation: 'update' }],
    });
    return {
      status: response.status,
      allowed: response.body?.checks?.[0]?.allowed as boolean | undefined,
    };
  }

  test("a writer's read of a public realm, re-asked at write, is allowed to write", async function (assert) {
    let writer = await askedAboutAWrite(
      createJWT(realm, WRITER, ['read', 'write']),
    );
    assert.strictEqual(writer.status, 200);
    assert.true(writer.allowed, 'the writer may update the card');

    let reader = await askedAboutAWrite(createJWT(realm, READER, ['read']));
    assert.strictEqual(reader.status, 200);
    assert.false(reader.allowed, 'a reader may not');

    let nobody = await askedAboutAWrite();
    assert.strictEqual(nobody.status, 200);
    assert.false(nobody.allowed, 'nor may a caller who is not signed in');
  });

  async function queriesDuring(fn: () => Promise<void>) {
    let execute = sinon.spy(dbAdapter, 'execute');
    try {
      await fn();
    } finally {
      execute.restore();
    }
    let sql = execute.getCalls().map((call) => String(call.args[0]));
    return {
      total: sql.length,
      permissionRows: sql.filter((q) =>
        q.includes('FROM realm_user_permissions'),
      ).length,
      // `userExists`, which the `users` row's grant is checked by.
      accountLookups: sql.filter((q) =>
        q.includes('SELECT EXISTS (SELECT 1 FROM users WHERE matrix_user_id'),
      ).length,
      // `isSessionRevoked`, which a session is checked for revocation by.
      revocationChecks: sql.filter((q) =>
        q.includes('SELECT sessions_revoked_at FROM users'),
      ).length,
    };
  }

  async function readNote(session?: string) {
    let req = request
      .get(`${realmURL.pathname}note`)
      .set('Accept', SupportedMimeType.CardJson);
    if (session) {
      req = req.set('Authorization', `Bearer ${session}`);
    }
    return (await req).status;
  }

  // A session's or an anonymous read of a public realm is answered from the
  // `*` row and resolves nobody's own rows, so holding the full rows must not
  // make it look an account up, and it reads the rows the same number of
  // times whoever makes it. A first read warms the realm's own caches (the
  // realm info, the definition lookup) so what is counted is the read itself.
  test('a public read looks up no account, and reads the rows the same number of times whoever makes it', async function (assert) {
    assert.strictEqual(await readNote(), 200, 'warm-up read');
    let counts: Record<string, Awaited<ReturnType<typeof queriesDuring>>> = {};
    for (let [who, session] of [
      ['anonymous', undefined],
      ['reader', createJWT(realm, READER, ['read'])],
      ['writer', createJWT(realm, WRITER, ['read', 'write'])],
    ] as const) {
      counts[who] = await queriesDuring(async () => {
        assert.strictEqual(await readNote(session), 200, `served to ${who}`);
      });
      assert.strictEqual(
        counts[who].accountLookups,
        0,
        `${who}: no account lookup (${counts[who].permissionRows} rows queries, ${counts[who].total} queries in all)`,
      );
    }
    assert.true(
      counts.anonymous.permissionRows >= 1,
      'the spy saw the request read the rows',
    );
    assert.strictEqual(
      counts.reader.permissionRows,
      counts.anonymous.permissionRows,
      "a reader's read queries the rows as often as an anonymous read",
    );
    assert.strictEqual(
      counts.writer.permissionRows,
      counts.anonymous.permissionRows,
      "and so does a writer's",
    );
  });

  // A request may be decided more than once, and its principal worked out
  // more than once, but it checks its session for revocation, and looks its
  // caller's account up, once.
  test("a session's request checks it for revocation, and looks its account up, once", async function (assert) {
    let writer = createJWT(realm, WRITER, ['read', 'write']);
    assert.strictEqual(await readNote(writer), 200, 'warm-up read');
    let read = await queriesDuring(async () => {
      assert.strictEqual(await readNote(writer), 200, 'served to the writer');
    });
    assert.strictEqual(
      read.revocationChecks,
      1,
      'the read checks the session once',
    );
    let capabilities = await queriesDuring(async () => {
      let { status, allowed } = await askedAboutAWrite(writer);
      assert.strictEqual(status, 200, 'the capability check answers');
      assert.true(allowed, 'the writer may write');
    });
    assert.strictEqual(
      capabilities.revocationChecks,
      1,
      'the capability check checks the session once',
    );
    assert.strictEqual(
      capabilities.accountLookups,
      1,
      "the capability check looks the writer's account up once",
    );
  });

  // A run token's read resolves the rows of the user the run acts as, which
  // honours the `users` row: that is the one cost of holding the full rows,
  // one account lookup, for the same answer the `*` row gives.
  test("a run token's read of a public realm with a users row costs one account lookup", async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, WRITER);
    let read = async () => {
      let response = await realm.handle(
        new Request(`${realmURL.href}note`, {
          headers: {
            Accept: SupportedMimeType.CardJson,
            Authorization: `Bearer ${token}`,
          },
        }),
      );
      return response?.status;
    };
    assert.strictEqual(await read(), 200, 'warm-up read');
    let counts = await queriesDuring(async () => {
      assert.strictEqual(await read(), 200, 'served to the run');
    });
    assert.true(
      counts.permissionRows >= 1,
      'the spy saw the request read the rows',
    );
    // At most one: a change that answers the `users` row's grant without the
    // lookup would bring this to zero, which is an improvement, not a break.
    assert.true(
      counts.accountLookups <= 1,
      `at most one account lookup, saw ${counts.accountLookups} (${counts.permissionRows} rows queries, ${counts.total} queries in all)`,
    );
  });
});

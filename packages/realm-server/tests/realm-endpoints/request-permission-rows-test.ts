import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import sinon from 'sinon';
import type { SuperTest, Test } from 'supertest';
import { rri, SupportedMimeType } from '@cardstack/runtime-common';
import type { Realm } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { createJWT, setupPermissionedRealmCached } from '../helpers/index.ts';

// Every request a realm answers carries the realm's full permission rows,
// including a read of a realm anyone may read, which the `*` row alone would
// answer. A route may go on to ask about a write on the same request, and
// from `*` alone a writer reads as someone who may not write. The rows are
// fetched whole for every request either way, so keeping them adds no query.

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
    // lookup, which a public read must never make.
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

  test("a writer's read of a public realm, asked again about a write, is answered as a writer's", async function (assert) {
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

  // Holding the full rows must not make a public read resolve anyone's own
  // rows: that would cost an account lookup for the `users` row. So a public
  // read looks no account up, and reads the rows the same number of times
  // whoever makes it. A first read warms the realm's own caches (the realm
  // info, the definition lookup) so what is counted is the read itself.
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
      accountLookups: sql.filter((q) => q.includes('FROM users ')).length,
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
    assert.strictEqual(
      counts.reader.permissionRows,
      counts.anonymous.permissionRows,
      'a reader costs the rows query count an anonymous read does',
    );
    assert.strictEqual(
      counts.writer.permissionRows,
      counts.anonymous.permissionRows,
      'and so does a writer',
    );
  });
});

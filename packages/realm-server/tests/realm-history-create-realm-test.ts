import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Test, SuperTest } from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query } from '@cardstack/runtime-common';
import {
  setChangeJournalSink,
  type ChangeJournalEvent,
} from '@cardstack/runtime-common/card-operations/telemetry';
import {
  realmSecretSeed,
  setupPermissionedRealmCached,
  testRealmURLFor,
} from './helpers/index.ts';
import { FailableChangeJournal } from './helpers/failable-change-journal.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

// Creating a realm writes its seed files straight to disk, outside the realm,
// so it appends one `scan` event by the realm's creator, which realm-historian
// records as the realm's first revision. The event obeys the journal's rule
// for which realms record, and a journal failure never fails the creation.
// The append is reported once the creation's transaction has finished, so
// `written` means the event committed.

interface JournalRow {
  realmId: string;
  author: string;
  channel: string;
  intent: unknown;
  changes: unknown;
}

module(basename(import.meta.filename), function (hooks) {
  let journal = new FailableChangeJournal();
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;

  // Below the server's root, which create-realm refuses to share with a realm.
  setupPermissionedRealmCached(hooks, {
    realmURL: testRealmURLFor('test/'),
    permissions: { '*': ['read'] },
    fileSystem: {},
    history: { journal },
    onRealmSetup(args: { request: SuperTest<Test>; dbAdapter: PgAdapter }) {
      request = args.request;
      dbAdapter = args.dbAdapter;
      journal.reset();
    },
  });

  let reported: ChangeJournalEvent[] = [];
  hooks.beforeEach(function () {
    reported = [];
    setChangeJournalSink((record) => reported.push(record));
  });
  hooks.afterEach(function () {
    setChangeJournalSink(undefined);
  });

  // The `boxel:change-journal` records reported, without their timings.
  function reports() {
    return reported.map(({ realm, outcome, paths, partial }) => ({
      realm,
      outcome,
      paths,
      partial,
    }));
  }

  async function createRealm(ownerUserId: string): Promise<string> {
    let response = await request
      .post('/_create-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          data: {
            type: 'realm',
            attributes: { name: 'History', endpoint: `realm-${uuidv4()}` },
          },
        }),
      );
    if (response.status !== 202) {
      throw new Error(
        `creating a realm answered ${response.status}: ${response.text}`,
      );
    }
    return response.body.data.id as string;
  }

  async function registryId(realmURL: string): Promise<string | undefined> {
    let [row] = await query(dbAdapter, [
      'SELECT id::text AS id FROM realm_registry WHERE url =',
      param(realmURL),
    ]);
    return row?.id as string | undefined;
  }

  // The realm's `realm_history_state.enabled`, or undefined with no row.
  async function recording(realmURL: string): Promise<boolean | undefined> {
    let [row] = await query(dbAdapter, [
      'SELECT state.enabled FROM realm_history_state state',
      'JOIN realm_registry registry ON registry.id = state.realm_id',
      'WHERE registry.url =',
      param(realmURL),
    ]);
    return row?.enabled as boolean | undefined;
  }

  async function events(realmURL: string): Promise<JournalRow[]> {
    let rows = await query(dbAdapter, [
      'SELECT realm_id::text AS realm_id, author, channel, intent, changes',
      'FROM realm_change_events WHERE realm_url =',
      param(realmURL),
      'ORDER BY seq',
    ]);
    return rows.map((row) => ({
      realmId: String(row.realm_id),
      author: String(row.author),
      channel: String(row.channel),
      intent: row.intent,
      changes: row.changes,
    }));
  }

  test('a new realm leaves one scan event, by its creator', async function (assert) {
    journal.recordNewRealms = true;
    let creator = `@user-${uuidv4()}:localhost`;

    let realmURL = await createRealm(creator);

    assert.true(await recording(realmURL), 'recording is on');
    assert.deepEqual(await events(realmURL), [
      {
        realmId: (await registryId(realmURL))!,
        author: creator,
        channel: 'system',
        intent: { kind: 'scan' },
        changes: [],
      },
    ]);
    assert.deepEqual(reports(), [
      { realm: realmURL, outcome: 'written', paths: 0, partial: false },
    ]);
  });

  test('a new realm created while the journal does not record new realms leaves no event', async function (assert) {
    let realmURL = await createRealm(`@user-${uuidv4()}:localhost`);

    assert.ok(await registryId(realmURL), 'the realm is registered');
    assert.strictEqual(
      await recording(realmURL),
      undefined,
      'its recording is off, with no state row',
    );
    assert.deepEqual(await events(realmURL), []);
  });

  test('a journal failure leaves no event and still creates the realm', async function (assert) {
    journal.recordNewRealms = true;
    journal.failNext = true;

    let realmURL = await createRealm(`@user-${uuidv4()}:localhost`);

    assert.ok(await registryId(realmURL), 'the realm is registered');
    assert.deepEqual(await events(realmURL), []);
    assert.deepEqual(reports(), [
      { realm: realmURL, outcome: 'failed', paths: 0, partial: false },
    ]);
  });

  test('a failure to turn recording on still creates the realm, with no event', async function (assert) {
    journal.recordNewRealms = true;
    journal.failRecordNext = true;

    let realmURL = await createRealm(`@user-${uuidv4()}:localhost`);

    assert.ok(await registryId(realmURL), 'the realm is registered');
    assert.strictEqual(
      await recording(realmURL),
      undefined,
      'its recording is off, with no state row',
    );
    assert.deepEqual(await events(realmURL), []);
    assert.deepEqual(reports(), [
      { realm: realmURL, outcome: 'skipped', paths: 0, partial: false },
    ]);
  });

  test('a new realm whose registration fails to commit after the append reports no written event', async function (assert) {
    journal.recordNewRealms = true;
    journal.failCommitNext = true;

    await assert.rejects(
      createRealm(`@user-${uuidv4()}:localhost`),
      /answered 500/,
      'creating the realm fails',
    );

    let [report, ...rest] = reported;
    assert.strictEqual(rest.length, 0, 'one record for the one append');
    assert.strictEqual(report?.outcome, 'failed', 'reported failed');
    assert.true(
      report?.error?.includes('commit_refused'),
      `with the commit's error: ${report?.error}`,
    );
    assert.strictEqual(
      await registryId(report.realm),
      undefined,
      'the realm is not registered',
    );
    assert.deepEqual(
      await events(report.realm),
      [],
      'the event rolled back with it',
    );
  });
});

import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import jsonwebtoken from 'jsonwebtoken';
import supertest, { type SuperTest, type Test } from 'supertest';

import {
  baseRealm,
  insertPermissions,
  rri,
  SupportedMimeType,
  type Realm,
} from '@cardstack/runtime-common';
import type {
  AppliedCodemod,
  CodemodNotice,
  CodemodReport,
} from '@cardstack/runtime-common/codemod-notices';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { setCodemodVersion } from '@cardstack/runtime-common/indexer-version';
import type { PgAdapter } from '@cardstack/postgres';
import { insertSourceRealmInRegistry } from '../lib/realm-registry-writes.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import {
  realmSecretSeed,
  setupPermissionedRealmCached,
  waitUntil,
} from './helpers/index.ts';

const ORIGIN = 'http://127.0.0.1:4445';
const garden = `${ORIGIN}/garden/`;
const OWNER = '@gardener:localhost';
// Administers the realm without owning it.
const WRITER = '@writer:localhost';
const READER = '@reader:localhost';
const STRANGER = '@stranger:localhost';

const IMPORTS = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;
// One field converts, one can't, and one definition converts whole.
const PLANT = `${IMPORTS}
export class Plant extends CardDef {
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { return this.name ?? 'none'; } });
  @field age = contains(StringField, { computeVia() { return Date.now(); } });
}

export class Pot extends CardDef {
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { return this.name ?? 'none'; } });
}
`;
// What is left once the fields that convert have been.
const ONLY_AGE = `${IMPORTS}
export class Plant extends CardDef {
  @field name = contains(StringField);
  @field age = contains(StringField, { computeVia() { return Date.now(); } });
}
`;
// The same, with another field in its place.
const ONLY_HEIGHT = ONLY_AGE.replace('field age', 'field height');
// Converts whole, and gives "null" in place of "undefined" for an unset name.
const NOTE = `${IMPORTS}
export class Plant extends CardDef {
  @field name = contains(StringField);
  @field note = contains(StringField, { computeVia() { return 'Plant: ' + this.name; } });
}
`;
const NOTHING_TO_CONVERT = `${IMPORTS}
export class Plant extends CardDef {
  @field name = contains(StringField);
}
`;

// Parses as no module, so the codemod changes nothing.
const BROKEN = 'export class {';

const CONVERSION = {
  at: Date.UTC(2027, 0, 15),
  revision: 'after',
  previousRevision: 'before',
} satisfies AppliedCodemod;

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let request: SuperTest<Test>;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: new URL(garden),
    permissions: {
      [OWNER]: ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
    },
    fileSystem: {
      'plant.gts': PLANT,
      'fern.json': {
        data: {
          attributes: { name: 'Fern' },
          meta: { adoptsFrom: { module: rri('./plant'), name: 'Plant' } },
        },
      },
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      request = supertest(args.testRealmHttpServer);
    },
  });

  hooks.beforeEach(async function () {
    setCodemodVersion('test-version');
    await insertSourceRealmInRegistry(dbAdapter, {
      url: garden,
      diskId: 'garden',
      ownerUsername: 'gardener',
    });
    // A deployed realm server's database lists the base realm, which says what
    // Node can index. The test stack's base realm is in another database.
    await insertPermissions(dbAdapter, new URL(baseRealm.url), {
      '*': ['read'],
      '@base_realm:localhost': ['read', 'realm-owner'],
    });
  });

  function operatorPost(
    path: string,
    body: unknown,
    claims: Record<string, unknown> = { operator: 'codemod' },
  ) {
    let token = jsonwebtoken.sign(claims, realmSecretSeed, {
      audience: ORIGIN,
      expiresIn: '5m',
    });
    return request
      .post(path)
      .set('Accept', 'application/json')
      .set('Content-Type', 'application/json')
      .set('Authorization', `Bearer ${token}`)
      .send(JSON.stringify(body));
  }

  async function dryRun() {
    let response = await operatorPost('/_codemod/dry-runs', {
      realmURL: garden,
    });
    if (response.status !== 202) {
      throw new Error(`answered ${response.status}: ${response.text}`);
    }
    await waitUntil(
      async () => {
        let jobs = (await dbAdapter.execute(
          `SELECT status FROM jobs WHERE job_type = 'codemod-dry-run'`,
        )) as { status: string }[];
        return jobs.every(({ status }) => status === 'resolved');
      },
      {
        timeout: 30000,
        interval: 50,
        timeoutMessage: 'expected the codemod dry run to end',
      },
    );
  }

  function release(
    body: unknown = { realmURL: garden },
    claims?: Record<string, unknown>,
  ) {
    return operatorPost('/_codemod/notice-releases', body, claims);
  }

  async function reportAndRelease() {
    await dryRun();
    let response = await release();
    if (response.status !== 200) {
      throw new Error(`answered ${response.status}: ${response.text}`);
    }
  }

  function authorized(call: Test, user: string | undefined): Test {
    return user
      ? call.set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user, sessionRoom: 'test-session' },
            realmSecretSeed,
          )}`,
        )
      : call;
  }

  function getReport(user?: string, realmURL = garden) {
    return authorized(
      request
        .get(`/_codemod-report?realm=${encodeURIComponent(realmURL)}`)
        .set('Accept', SupportedMimeType.JSONAPI),
      user,
    );
  }

  async function reportFor(user: string): Promise<CodemodReport> {
    let response = await getReport(user);
    if (response.status !== 200) {
      throw new Error(`answered ${response.status}: ${response.text}`);
    }
    return response.body.data.attributes;
  }

  function getNotices(user?: string) {
    return authorized(
      request.get('/_codemod-notices').set('Accept', SupportedMimeType.JSONAPI),
      user,
    );
  }

  async function noticesFor(
    user: string,
  ): Promise<({ realm: string } & CodemodNotice)[]> {
    let { status, text, body } = await getNotices(user);
    if (status !== 200) {
      throw new Error(`answered ${status}: ${text}`);
    }
    return body.data.map(
      ({ id, attributes }: { id: string; attributes: CodemodNotice }) => ({
        realm: id,
        ...attributes,
      }),
    );
  }

  async function reasonsFor(user: string): Promise<string[]> {
    return (await noticesFor(user)).map(({ reason }) => reason);
  }

  async function versionFor(user: string): Promise<string> {
    let [notice] = await noticesFor(user);
    return notice.version;
  }

  function dismiss(user: string | undefined, body: unknown) {
    return authorized(
      request
        .post('/_codemod-notices/dismiss')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json'),
      user,
    ).send(JSON.stringify(body));
  }

  async function markApplied(
    applied: (AppliedCodemod & {
      files?: { path: string; from: string; to: string; putBack?: true }[];
    })[],
  ) {
    await dbAdapter.execute(
      `UPDATE realm_codemods SET applied = $2::jsonb WHERE realm_url = $1`,
      {
        bind: [
          garden,
          JSON.stringify(applied.map((entry) => ({ files: [], ...entry }))),
        ],
      },
    );
  }

  // When the realm's notice period started.
  async function releasedAt(realmURL = garden): Promise<number | null> {
    let [row] = (await dbAdapter.execute(
      `SELECT notice_released_at FROM realm_codemods WHERE realm_url = $1`,
      { bind: [realmURL] },
    )) as { notice_released_at: string | null }[];
    return row.notice_released_at === null
      ? null
      : Number(row.notice_released_at);
  }

  async function setArchived(isArchived: boolean) {
    await dbAdapter.execute(
      `INSERT INTO realm_metadata (url, archived_at)
       VALUES ($1, CASE WHEN $2 THEN now() END)
       ON CONFLICT (url) DO UPDATE SET archived_at = EXCLUDED.archived_at`,
      { bind: [garden, isArchived] },
    );
  }

  async function editReport(edit: (report: RealmReport) => void) {
    let [{ report }] = (await dbAdapter.execute(
      `SELECT report FROM realm_codemods WHERE realm_url = $1`,
      { bind: [garden] },
    )) as unknown as { report: RealmReport }[];
    edit(report);
    await dbAdapter.execute(
      `UPDATE realm_codemods SET report = $2::jsonb WHERE realm_url = $1`,
      { bind: [garden, JSON.stringify(report)] },
    );
  }

  test('a report that has not been released is shown to nobody', async function (assert) {
    await dryRun();

    for (let user of [OWNER, WRITER]) {
      assert.strictEqual((await getReport(user)).status, 404, user);
      assert.deepEqual(await noticesFor(user), [], user);
      let dismissed = await dismiss(user, { realm: garden, version: 'any' });
      assert.strictEqual(dismissed.status, 404, user);
    }
  });

  test("the realm's owner and its other administrators read the released report", async function (assert) {
    let before = Date.now();
    await reportAndRelease();

    for (let user of [OWNER, WRITER]) {
      let response = await getReport(user);
      assert.strictEqual(response.status, 200, user);
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      assert.strictEqual(response.body.data.type, 'codemod-report');
      assert.strictEqual(response.body.data.id, garden);
    }

    let report = await reportFor(OWNER);
    assert.true(Date.parse(report.releasedAt) >= before);
    assert.true(Date.parse(report.reportedAt) >= before);
    assert.strictEqual(report.conversion, null);
    assert.strictEqual(
      report.convertsAfter,
      new Date((await releasedAt())! + 14 * 24 * 60 * 60 * 1000).toISOString(),
      'two weeks after the notice was released',
    );
    let plant = report.definitions.find((d) => d.definition === 'Plant')!;
    let pot = report.definitions.find((d) => d.definition === 'Pot')!;
    assert.strictEqual(plant.module, `${garden}plant.gts`);
    assert.deepEqual(
      plant.converts.map(({ field }) => field),
      ['title'],
    );
    assert.deepEqual(
      plant.left.map(({ field, code, because, needsPerson }) => ({
        field,
        code,
        because,
        needsPerson,
      })),
      [{ field: 'age', code: 'reads-clock', because: null, needsPerson: true }],
    );
    assert.true(plant.left[0].message.length > 0, 'it says why');
    assert.deepEqual(
      pot.converts.map(({ field }) => field),
      ['title'],
    );
    assert.deepEqual(pot.left, []);
    assert.deepEqual(
      report.stopsWorking,
      [
        {
          module: `${garden}plant.gts`,
          definition: 'Plant',
          because: [{ module: `${garden}plant.gts` }],
        },
      ],
      'the one with a field that is left',
    );
  });

  test('anyone who does not administer the realm gets the answer they get when it has no report', async function (assert) {
    let callers = [READER, STRANGER, undefined];
    let answers = async () =>
      await Promise.all(
        callers.map(async (user) => {
          let { status, text } = await getReport(user);
          return { status, text };
        }),
      );
    let withoutReport = await answers();
    assert.deepEqual(
      withoutReport.map(({ status }) => status),
      [403, 403, 401],
    );

    await reportAndRelease();

    assert.deepEqual(await answers(), withoutReport);
    for (let user of [READER, STRANGER]) {
      assert.deepEqual(await noticesFor(user), [], user);
      let dismissed = await dismiss(user, { realm: garden, version: 'any' });
      assert.strictEqual(dismissed.status, 403, user);
    }
    assert.strictEqual((await getNotices()).status, 401);
    let dismissed = await dismiss(undefined, {
      realm: garden,
      version: 'any',
    });
    assert.strictEqual(dismissed.status, 401);
  });

  test('a notice lasts until its reader dismisses it, and comes back when it says something else', async function (assert) {
    await reportAndRelease();
    let [{ version, ...notice }] = await noticesFor(OWNER);
    assert.deepEqual(notice, {
      realm: garden,
      reason: 'about-to-be-converted',
      releasedAt: new Date((await releasedAt())!).toISOString(),
      workLeft: 1,
      stopsWorking: 1,
      valuesChange: 0,
    });

    let dismissed = await dismiss(OWNER, { realm: garden, version });
    assert.strictEqual(dismissed.status, 204);
    assert.deepEqual(await reasonsFor(OWNER), []);
    assert.deepEqual(
      await reasonsFor(WRITER),
      ['about-to-be-converted'],
      "it is still there for the realm's other administrator",
    );
    assert.strictEqual(
      (await getReport(OWNER)).status,
      200,
      'the report can still be read',
    );

    await dryRun();
    assert.deepEqual(
      await reasonsFor(OWNER),
      [],
      'a dry run that finds the same keeps it away',
    );

    await realm.write('plant.gts', ONLY_AGE);
    await markApplied([CONVERSION]);
    await dryRun();
    assert.deepEqual(await reasonsFor(OWNER), ['converted-with-work-left']);
  });

  test('a dismissed notice comes back when there is something else to fix, though the counts are the same', async function (assert) {
    await realm.write('plant.gts', ONLY_AGE);
    await reportAndRelease();
    let [{ version, ...before }] = await noticesFor(OWNER);
    await dismiss(OWNER, { realm: garden, version });
    assert.deepEqual(await reasonsFor(OWNER), []);

    await realm.write('plant.gts', ONLY_HEIGHT);
    await dryRun();

    let [{ version: newVersion, ...after }] = await noticesFor(OWNER);
    assert.deepEqual(after, before);
    assert.notStrictEqual(newVersion, version);
  });

  test('dismissing a notice that another has replaced leaves the new one', async function (assert) {
    await reportAndRelease();
    let version = await versionFor(OWNER);
    await markApplied([CONVERSION]);

    let dismissed = await dismiss(OWNER, { realm: garden, version });

    assert.strictEqual(dismissed.status, 204);
    assert.deepEqual(await reasonsFor(OWNER), ['converted-with-work-left']);
  });

  test('a notice counts the fields whose values can change', async function (assert) {
    await realm.write('plant.gts', NOTE);
    await reportAndRelease();

    let [{ reason, workLeft, stopsWorking, valuesChange }] =
      await noticesFor(OWNER);
    assert.deepEqual(
      { reason, workLeft, stopsWorking, valuesChange },
      {
        reason: 'about-to-be-converted',
        workLeft: 0,
        stopsWorking: 0,
        valuesChange: 1,
      },
    );
  });

  test('a notice and its period end when nothing is left to do, and a later release starts another', async function (assert) {
    await reportAndRelease();
    let first = (await releasedAt())!;
    await dismiss(OWNER, { realm: garden, version: await versionFor(OWNER) });
    // A commit that only added helpers for another realm converts nothing.
    await markApplied([{ ...CONVERSION, forRealm: `${ORIGIN}/elsewhere/` }]);
    await realm.write('plant.gts', NOTHING_TO_CONVERT);
    await dryRun();

    assert.deepEqual(await noticesFor(WRITER), []);
    assert.deepEqual((await reportFor(OWNER)).definitions, []);
    assert.strictEqual(await releasedAt(), null);

    await realm.write('plant.gts', PLANT);
    await dryRun();
    assert.strictEqual(
      await releasedAt(),
      null,
      'the period waits for an operator',
    );

    assert.deepEqual((await release()).body, {
      released: 1,
      alreadyReleased: 0,
    });
    assert.true((await releasedAt())! > first);
    assert.deepEqual(
      await reasonsFor(OWNER),
      ['about-to-be-converted'],
      'who dismissed the first one is told again',
    );
  });

  test('a notice period outlasts a dry run that skips the realm, and one after its conversion', async function (assert) {
    await reportAndRelease();
    let released = await releasedAt();

    await setArchived(true);
    await dryRun();
    assert.strictEqual(await releasedAt(), released, 'skipped');
    await setArchived(false);

    await realm.write('plant.gts', NOTHING_TO_CONVERT);
    await dbAdapter.execute(
      `UPDATE realm_codemods SET applying = '{}' WHERE realm_url = $1`,
      { bind: [garden] },
    );
    await dryRun();
    assert.strictEqual(await releasedAt(), released, 'not recorded yet');

    await dbAdapter.execute(
      `UPDATE realm_codemods SET applying = NULL WHERE realm_url = $1`,
      { bind: [garden] },
    );
    await markApplied([CONVERSION]);
    await dryRun();
    assert.strictEqual(await releasedAt(), released, 'converted');
  });

  test('after the conversion, the report says what is left and which revision to revert to', async function (assert) {
    await reportAndRelease();
    await realm.write('plant.gts', ONLY_AGE);
    await markApplied([
      {
        at: 1,
        revision: 'older',
        previousRevision: 'oldest',
        files: [{ path: 'plant.gts', from: 'before', to: 'after' }],
        fields: [
          {
            module: 'plant.gts',
            definition: 'Plant',
            field: 'label',
            differsWhenEmpty: [],
          },
        ],
      },
      {
        ...CONVERSION,
        files: [{ path: 'plant.gts', from: 'before', to: 'after' }],
        fields: [
          {
            module: 'plant.gts',
            definition: 'Plant',
            field: 'title',
            differsWhenEmpty: [{ kind: 'number' }],
          },
        ],
      },
      {
        at: CONVERSION.at + 1,
        revision: 'helpers',
        previousRevision: 'after',
        forRealm: `${ORIGIN}/elsewhere/`,
      },
    ]);
    await dryRun();

    let report = await reportFor(OWNER);

    let {
      fields: [older, { differsWhenEmpty, ...converted }],
      ...conversion
    } = report.conversion!;
    assert.deepEqual(conversion, {
      at: '2027-01-15T00:00:00.000Z',
      revision: 'after',
      revertTo: 'oldest',
      files: ['plant.gts'],
    });
    assert.strictEqual(older.field, 'label', 'every conversion counts');
    assert.deepEqual(converted, {
      module: `${garden}plant.gts`,
      definition: 'Plant',
      field: 'title',
    });
    assert.deepEqual(
      differsWhenEmpty.map(({ kind, because }) => ({ kind, because })),
      [{ kind: 'number', because: null }],
    );
    assert.true(differsWhenEmpty[0].message.length > 0, 'it says how');
    assert.strictEqual(report.convertsAfter, null, 'it was converted');
    assert.deepEqual(
      report.definitions.map(({ definition, converts, left }) => ({
        definition,
        converts,
        left: left.map(({ field, code }) => [field, code]),
      })),
      [
        {
          definition: 'Plant',
          converts: [],
          left: [['age', 'reads-clock']],
        },
      ],
    );
  });

  test('the report names the files somebody put back after the conversion', async function (assert) {
    await reportAndRelease();
    assert.deepEqual((await reportFor(OWNER)).reverted, []);
    await markApplied([
      {
        ...CONVERSION,
        files: [
          {
            path: 'plant.gts',
            from: computeContentHash(PLANT),
            to: 'converted',
          },
        ],
        fields: [
          {
            module: 'plant.gts',
            definition: 'Plant',
            field: 'title',
            differsWhenEmpty: [],
          },
        ],
      },
    ]);
    await dryRun();

    let report = await reportFor(OWNER);

    assert.deepEqual(report.reverted, ['plant.gts']);
    assert.deepEqual(
      report.conversion,
      {
        at: '2027-01-15T00:00:00.000Z',
        revision: 'after',
        revertTo: null,
        files: [],
        fields: [],
      },
      'nothing of the conversion is left to undo',
    );

    await markApplied([
      {
        ...CONVERSION,
        files: [
          { path: 'plant.gts', from: 'before', to: 'after', putBack: true },
        ],
      },
      {
        at: CONVERSION.at,
        revision: 'later',
        previousRevision: 'between',
        files: [{ path: 'label.gts', from: 'before', to: 'after' }],
      },
    ]);
    let { conversion } = await reportFor(OWNER);
    assert.strictEqual(
      conversion!.revertTo,
      'between',
      'undoing goes back no further than the first conversion that stands',
    );
    assert.deepEqual(conversion!.files, ['label.gts']);
    assert.deepEqual(
      report.definitions.flatMap(({ converts }) => converts),
      [],
    );
  });

  test('a file converted again after somebody put it back counts only from then on', async function (assert) {
    await reportAndRelease();
    let changed = (path: string) => ({ path, from: 'before', to: 'after' });
    let rewrote = (module: string, field: string) => ({
      module,
      definition: 'Plant',
      field,
      differsWhenEmpty: [],
    });
    let again = {
      at: CONVERSION.at + 1,
      revision: 'r9',
      previousRevision: 'r8',
      files: [changed('plant.gts')],
      fields: [rewrote('plant.gts', 'title')],
    };
    let first = {
      at: CONVERSION.at,
      revision: 'r2',
      previousRevision: 'r1',
      files: [{ ...changed('plant.gts'), putBack: true as const }],
      fields: [rewrote('plant.gts', 'title'), rewrote('plant.gts', 'label')],
    };
    let conversion = async () => {
      let { revertTo, files, fields } = (await reportFor(OWNER)).conversion!;
      return { revertTo, files, fields: fields.map(({ field }) => field) };
    };

    await markApplied([first, again]);
    assert.deepEqual(await conversion(), {
      revertTo: 'r8',
      files: ['plant.gts'],
      fields: ['title'],
    });

    await markApplied([
      {
        ...first,
        files: [...first.files, changed('label.gts')],
        fields: [...first.fields, rewrote('label.gts', 'text')],
      },
      again,
    ]);
    assert.deepEqual(
      await conversion(),
      {
        revertTo: 'r1',
        files: ['label.gts', 'plant.gts'],
        fields: ['text', 'title'],
      },
      'the first conversion still has a file in place',
    );
  });

  test('a conversion that the history has not recorded yet has no revision to revert to', async function (assert) {
    await reportAndRelease();
    await markApplied([{ at: CONVERSION.at }]);

    assert.deepEqual((await reportFor(OWNER)).conversion, {
      at: '2027-01-15T00:00:00.000Z',
      revision: null,
      revertTo: null,
      files: [],
      fields: [],
    });
  });

  test('an archived realm has no notice', async function (assert) {
    await reportAndRelease();
    await setArchived(true);

    assert.deepEqual(await noticesFor(OWNER), []);
  });

  test("an archived realm's notice period cannot start", async function (assert) {
    await dryRun();
    await setArchived(true);

    assert.deepEqual((await release({ all: true })).body, {
      released: 0,
      alreadyReleased: 0,
    });
    assert.strictEqual((await release()).status, 409);
    assert.strictEqual(await releasedAt(), null);

    await setArchived(false);
    assert.deepEqual((await release({ all: true })).body, {
      released: 1,
      alreadyReleased: 0,
    });
    assert.ok(await releasedAt());
  });

  test('a report released before there was anything to convert starts no notice period', async function (assert) {
    await realm.write('plant.gts', BROKEN);
    await dryRun();
    assert.deepEqual((await release()).body, {
      released: 1,
      alreadyReleased: 0,
    });

    let [waiting] = await noticesFor(OWNER);
    assert.strictEqual(waiting.reason, 'report-waiting');
    assert.strictEqual(waiting.workLeft, 1, 'the file that does not parse');
    assert.strictEqual((await reportFor(OWNER)).convertsAfter, null);
    assert.strictEqual(await releasedAt(), null);
    assert.deepEqual((await release()).body, {
      released: 0,
      alreadyReleased: 1,
    });

    await realm.write('plant.gts', PLANT);
    await dryRun();
    assert.deepEqual(
      await reasonsFor(OWNER),
      ['report-waiting'],
      'nobody is told of a conversion before an operator releases that notice',
    );
    assert.strictEqual(await releasedAt(), null);

    let before = Date.now();
    assert.deepEqual((await release()).body, {
      released: 1,
      alreadyReleased: 0,
    });
    let [converting] = await noticesFor(OWNER);
    assert.strictEqual(converting.reason, 'about-to-be-converted');
    assert.true(Date.parse(converting.releasedAt) >= before);
    assert.true((await releasedAt())! >= before);
  });

  test('a late dismissal of an old notice does not bring back a newer one', async function (assert) {
    await reportAndRelease();
    let old = await versionFor(OWNER);
    await markApplied([CONVERSION]);
    let newer = await versionFor(OWNER);

    for (let version of [newer, old]) {
      let dismissed = await dismiss(OWNER, { realm: garden, version });
      assert.strictEqual(dismissed.status, 204);
      assert.deepEqual(await reasonsFor(OWNER), []);
    }
  });

  test('a cause in another realm gives a notice, and names a module only to those who can read that realm', async function (assert) {
    let meadow = `${ORIGIN}/meadow/`;
    let text = `${meadow}text.ts`;
    await insertPermissions(dbAdapter, new URL(meadow), {
      [WRITER]: ['read'],
    });
    await dryRun();
    // What a dry run stores of a field that calls another realm's functions:
    // one that reads the clock, and one that needs a BXL version.
    await editReport((report) => {
      let plant = report.definitions.find((d) => d.definition === 'Plant')!;
      let [, age] = plant.fields;
      age.reasons = [
        { code: 'reads-clock', module: text },
        { code: 'module-not-writable', module: text },
      ];
      report.definitions = [{ ...plant, fields: [age] }];
      report.stopsWorking = [
        {
          module: plant.module,
          definition: 'Plant',
          because: [{ module: text, realm: meadow }],
        },
      ];
      report.convertFirst = [
        { realm: meadow, modules: [{ module: text, functions: ['label'] }] },
      ];
      report.unreadImports = [
        { module: plant.module, specifier: './gone', why: 'missing' },
        { module: text, specifier: './secret', why: 'missing' },
      ];
      report.files = [
        ...report.files.map((file) => ({ ...file, changed: false })),
        {
          module: text,
          realm: meadow,
          contentHash: 'hash',
          listed: false,
          changed: false,
          needs: [],
        },
      ];
    });
    assert.strictEqual((await release()).status, 200);

    let [notice] = await noticesFor(OWNER);
    assert.strictEqual(
      notice.reason,
      'about-to-be-converted',
      'it can be converted once the other realm has the function in BXL',
    );
    assert.strictEqual(notice.workLeft, 0);
    assert.strictEqual(notice.stopsWorking, 1);

    let seenBy = async (user: string) => {
      let report = await reportFor(user);
      return {
        left: report.definitions[0].left.map(({ because }) => because),
        stops: report.stopsWorking[0].because,
        convertFirst: report.convertFirst.map(({ realm }) => realm),
        unreadImports: report.unreadImports.map(({ specifier }) => specifier),
      };
    };
    assert.deepEqual(await seenBy(WRITER), {
      left: [{ module: text }, { module: text }],
      stops: [{ module: text }],
      convertFirst: [meadow],
      unreadImports: ['./gone', './secret'],
    });
    let unnamed = { module: null };
    assert.deepEqual(await seenBy(OWNER), {
      left: [unnamed, unnamed],
      stops: [unnamed],
      convertFirst: [],
      unreadImports: ['./gone'],
    });
    assert.false((await getReport(OWNER)).text.includes(meadow));

    await editReport((report) => {
      report.convertFirst = [];
    });
    assert.deepEqual(
      await reasonsFor(OWNER),
      ['report-waiting'],
      'cards will stop being indexed, though nothing here has to change',
    );
  });

  test('releasing a notice again keeps when it was first released', async function (assert) {
    await dryRun();
    let first = await release();
    assert.strictEqual(first.status, 200);
    assert.deepEqual(first.body, { released: 1, alreadyReleased: 0 });
    let released = await releasedAt();

    let again = await release();

    assert.strictEqual(again.status, 200);
    assert.deepEqual(again.body, { released: 0, alreadyReleased: 1 });
    assert.strictEqual(await releasedAt(), released);
  });

  test('releasing every notice covers the realms with something to tell, and no published copy', async function (assert) {
    await dryRun();
    let copyRow = async (name: string, kind: string, state: string) => {
      let url = `${ORIGIN}/${name}/`;
      await dbAdapter.execute(
        `INSERT INTO realm_registry
           (url, kind, disk_id, owner_username, source_url)
         VALUES ($1, $2, $3, 'gardener', $4)`,
        { bind: [url, kind, name, kind === 'published' ? garden : null] },
      );
      await insertPermissions(dbAdapter, new URL(url), {
        [OWNER]: ['read', 'write', 'realm-owner'],
      });
      await dbAdapter.execute(
        `INSERT INTO realm_codemods
           (realm_url, state, report, translator_version, job_id, dry_run_at)
         SELECT $1, $2, report, translator_version, job_id, dry_run_at
           FROM realm_codemods WHERE realm_url = $3`,
        { bind: [url, state, garden] },
      );
      return url;
    };
    let meadow = await copyRow('meadow', 'source', 'partly-converted');
    let quiet = await copyRow('quiet', 'source', 'nothing-to-do');
    await dbAdapter.execute(
      `UPDATE realm_codemods SET report = report || $2::jsonb
        WHERE realm_url = $1`,
      {
        bind: [
          quiet,
          JSON.stringify({ definitions: [], stopsWorking: [], files: [] }),
        ],
      },
    );
    let published = await copyRow('published', 'published', 'reported');

    let response = await release({ all: true });

    assert.strictEqual(response.status, 200);
    assert.deepEqual(response.body, { released: 2, alreadyReleased: 0 });
    assert.ok(await releasedAt());
    assert.ok(await releasedAt(meadow));
    assert.strictEqual(await releasedAt(quiet), null);
    assert.strictEqual(await releasedAt(published), null);
    assert.deepEqual(
      (await noticesFor(OWNER)).map((notice) => notice.realm),
      [garden, meadow],
      'one notice for each realm the caller administers',
    );
    for (let realmURL of [quiet, published]) {
      assert.strictEqual((await release({ realmURL })).status, 409, realmURL);
    }
  });

  test('only an operator token for the codemod releases a notice, of a realm with a report', async function (assert) {
    assert.strictEqual((await release()).status, 409, 'no dry run yet');
    await dryRun();

    let refused = await release(
      { realmURL: garden },
      { operator: 'system-keys' },
    );
    assert.strictEqual(refused.status, 401);
    for (let body of [
      {},
      null,
      { realmURL: garden, all: true },
      { all: false },
      { realmURL: 1 },
    ]) {
      let malformed = await release(body);
      assert.strictEqual(malformed.status, 400, JSON.stringify(body));
    }
    assert.strictEqual(await releasedAt(), null);
  });

  test('a call that names no realm, or a dismissal of no notice, is a bad request', async function (assert) {
    await reportAndRelease();

    let unnamed = await authorized(
      request.get('/_codemod-report').set('Accept', SupportedMimeType.JSONAPI),
      OWNER,
    );
    assert.strictEqual(unnamed.status, 400);
    for (let body of [
      { version: 'any' },
      { realm: garden },
      { realm: garden, version: '' },
      { realm: garden, version: 1 },
    ]) {
      let malformed = await dismiss(OWNER, body);
      assert.strictEqual(malformed.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await reasonsFor(OWNER), ['about-to-be-converted']);
  });
});

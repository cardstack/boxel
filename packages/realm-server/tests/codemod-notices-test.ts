import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import jsonwebtoken from 'jsonwebtoken';
import supertest, { type SuperTest, type Test } from 'supertest';

import {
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
const NOTHING_TO_CONVERT = `${IMPORTS}
export class Plant extends CardDef {
  @field name = contains(StringField);
}
`;

const CONVERSION: AppliedCodemod = {
  at: Date.UTC(2027, 0, 15),
  revision: 'after',
  previousRevision: 'before',
};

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

  function dismiss(user: string | undefined, body: unknown) {
    return authorized(
      request
        .post('/_codemod-notices/dismiss')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json'),
      user,
    ).send(JSON.stringify(body));
  }

  async function markApplied(applied: AppliedCodemod[]) {
    await dbAdapter.execute(
      `UPDATE realm_codemods SET applied = $2::jsonb WHERE realm_url = $1`,
      { bind: [garden, JSON.stringify(applied)] },
    );
  }

  async function releasedAt(realmURL = garden): Promise<number | null> {
    let [row] = (await dbAdapter.execute(
      `SELECT notice_released_at FROM realm_codemods WHERE realm_url = $1`,
      { bind: [realmURL] },
    )) as { notice_released_at: string | null }[];
    return row.notice_released_at === null
      ? null
      : Number(row.notice_released_at);
  }

  test('a report that has not been released is shown to nobody', async function (assert) {
    await dryRun();

    for (let user of [OWNER, WRITER]) {
      assert.strictEqual((await getReport(user)).status, 404, user);
      assert.deepEqual(await noticesFor(user), [], user);
      let dismissed = await dismiss(user, {
        realm: garden,
        reason: 'about-to-be-converted',
      });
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
    assert.true(plant.stopsWorking, 'a field of it is left');
    assert.deepEqual(
      pot.converts.map(({ field }) => field),
      ['title'],
    );
    assert.deepEqual(pot.left, []);
    assert.false(pot.stopsWorking, 'all of it converts');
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
      let dismissed = await dismiss(user, {
        realm: garden,
        reason: 'about-to-be-converted',
      });
      assert.strictEqual(dismissed.status, 403, user);
    }
    assert.strictEqual((await getNotices()).status, 401);
    let dismissed = await dismiss(undefined, {
      realm: garden,
      reason: 'about-to-be-converted',
    });
    assert.strictEqual(dismissed.status, 401);
  });

  test('a notice lasts until its reader dismisses it, and comes back for another reason', async function (assert) {
    await reportAndRelease();
    let [notice] = await noticesFor(OWNER);
    assert.deepEqual(notice, {
      realm: garden,
      reason: 'about-to-be-converted',
      releasedAt: new Date((await releasedAt())!).toISOString(),
      workLeft: 1,
    });

    let dismissed = await dismiss(OWNER, {
      realm: garden,
      reason: 'about-to-be-converted',
    });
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
    assert.deepEqual(await reasonsFor(OWNER), [], 'a dry run keeps it away');

    await realm.write('plant.gts', ONLY_AGE);
    await markApplied([CONVERSION]);
    await dryRun();
    assert.deepEqual(await reasonsFor(OWNER), ['converted-with-work-left']);
  });

  test('dismissing a notice that another has replaced leaves the new one', async function (assert) {
    await reportAndRelease();
    await markApplied([CONVERSION]);

    let dismissed = await dismiss(OWNER, {
      realm: garden,
      reason: 'about-to-be-converted',
    });

    assert.strictEqual(dismissed.status, 204);
    assert.deepEqual(await reasonsFor(OWNER), ['converted-with-work-left']);
  });

  test('a notice ends when nothing is left to do', async function (assert) {
    await reportAndRelease();
    let released = await releasedAt();
    await realm.write('plant.gts', NOTHING_TO_CONVERT);
    await dryRun();

    assert.deepEqual(await noticesFor(OWNER), []);
    assert.deepEqual((await reportFor(OWNER)).definitions, []);
    assert.strictEqual(
      await releasedAt(),
      released,
      'a dry run keeps when the notice was released',
    );
  });

  test('after the conversion, the report says what is left and which revision to revert to', async function (assert) {
    await reportAndRelease();
    await realm.write('plant.gts', ONLY_AGE);
    await markApplied([
      { at: 1, revision: 'older', previousRevision: 'oldest' },
      CONVERSION,
      {
        at: CONVERSION.at! + 1,
        revision: 'helpers',
        previousRevision: 'after',
        forRealm: `${ORIGIN}/elsewhere/`,
      },
    ]);
    await dryRun();

    let report = await reportFor(OWNER);

    assert.deepEqual(report.conversion, {
      at: '2027-01-15T00:00:00.000Z',
      revision: 'after',
      revertTo: 'before',
    });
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

  test('a conversion that the history has not recorded yet has no revision to revert to', async function (assert) {
    await reportAndRelease();
    await markApplied([{ at: CONVERSION.at }]);

    assert.deepEqual((await reportFor(OWNER)).conversion, {
      at: '2027-01-15T00:00:00.000Z',
      revision: null,
      revertTo: null,
    });
  });

  test('an archived realm has no notice', async function (assert) {
    await reportAndRelease();
    await dbAdapter.execute(
      `INSERT INTO realm_metadata (url, archived_at) VALUES ($1, now())
       ON CONFLICT (url) DO UPDATE SET archived_at = EXCLUDED.archived_at`,
      { bind: [garden] },
    );

    assert.deepEqual(await noticesFor(OWNER), []);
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

  test('a call that names no realm, or a dismissal of no known reason, is a bad request', async function (assert) {
    await reportAndRelease();

    let unnamed = await authorized(
      request.get('/_codemod-report').set('Accept', SupportedMimeType.JSONAPI),
      OWNER,
    );
    assert.strictEqual(unnamed.status, 400);
    for (let body of [
      { reason: 'about-to-be-converted' },
      { realm: garden },
      { realm: garden, reason: 'other' },
    ]) {
      let malformed = await dismiss(OWNER, body);
      assert.strictEqual(malformed.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await reasonsFor(OWNER), ['about-to-be-converted']);
  });
});

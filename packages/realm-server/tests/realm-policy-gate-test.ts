import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { Test, SuperTest, Response } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  archiveRealm,
  DURING_PRERENDER_HEADER,
  insertPermissions,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
} from '@cardstack/runtime-common';
import {
  newOperationScope,
  resolveGatedOperation,
  resolveOperation,
  scopeCallerFor,
  setPolicyDecisionSink,
  type PolicyDecisionEvent,
} from '@cardstack/runtime-common/card-operations';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createJWT,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { policyWarningsDuring } from './helpers/policy-log.ts';

// The worked example's topology. The Education realm holds the cards a policy
// governs, and its policy card lives in an Org realm nobody the Education
// realm serves can read. A teacher holds no permission on the Education realm
// at all, and a reader may read it but not write it, so every request either
// of them makes that the realm ACL declines reaches the policy gate.
const EDUCATION = 'http://127.0.0.1:4444/education/';
const ORG = 'http://127.0.0.1:4444/org/';
const POLICY_CARD = `${ORG}policies/education`;
const ADMIN = '@education-admin:localhost';
const ORG_ADMIN = '@org-admin:localhost';
const READER = '@reader:localhost';
const TEACHER = '@teacher:localhost';
const COLLEAGUE = '@colleague:localhost';

const INSUFFICIENT = 'Insufficient permissions to perform this action';
const MISSING_AUTH = 'Missing Authorization header';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const CLASSROOM = { module: `${EDUCATION}classroom`, name: 'Classroom' };
const BULLETIN = { module: `${EDUCATION}bulletin`, name: 'Bulletin' };
const SYLLABUS = { module: `${EDUCATION}syllabus`, name: 'Syllabus' };
const STUDENT = { module: `${EDUCATION}student`, name: 'Student' };

// A type as a write's document names it.
function adoptsFrom(ref: { module: string; name: string }) {
  return { module: rri(ref.module), name: ref.name };
}

// Is the caller one of the classroom's teachers. Written with `any` and `==`
// because that is exact. BXL's `contains` matches substrings, and a policy
// that tests membership with it does not compile.
const TEACHES = '.teacherIds | any(. == actor())';
const LEADS = '.leadTeacherIds | any(. == actor())';

const STUDENT_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Student extends CardDef {
    @field name = contains(StringField);
    @field standing = contains(StringField);
  }
`;

const CLASSROOM_MODULE = `
  import { contains, containsMany, field, linksToMany, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation, params, actor } from "@cardstack/base/operations";
  import { Student } from "./student";

  export class ClassroomActivity extends CardDef {
    @field note = contains(StringField);
    @field author = contains(StringField);
  }

  export class Classroom extends CardDef {
    @field title = contains(StringField);
    @field teacherIds = containsMany(StringField);
    @field leadTeacherIds = containsMany(StringField);
    @field students = linksToMany(() => Student);
    @field honorRoll = linksToMany(() => Student, {
      query: {
        filter: { eq: { standing: 'honors' } },
        page: { size: 10, number: 0 },
      },
    });

    @operation static rename = {
      base: 'transform',
      params: { title: StringField },
      set: { title: params('title') },
    };

    @operation static archive = {
      base: 'transform',
      set: { title: 'Archived' },
    };

    @operation static appendActivity = {
      base: 'create',
      of: () => ClassroomActivity,
      params: { note: StringField },
      fill: { note: params('note'), author: actor() },
    };

    @operation static notifyParents = {
      base: 'callApi',
      url: 'https://api.example.com/notify',
    };
  }

  export class Homeroom extends Classroom {}
`;

const BULLETIN_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Bulletin extends CardDef {
    @field body = contains(StringField);
  }
`;

// A module that re-exports a type defined elsewhere. A rule may name the type
// through it, and the index records the type under the module that defines it.
const SCHOOL_MODULE = `
  export { Syllabus } from "./syllabus";
`;

// A stored title the `Syllabus` predicate throws on, distinctive enough that
// a log line quoting it is found by a plain substring search.
const ALGEBRA_TITLE = 'Algebra, stored as 7f3c-quoted-nowhere';
const SYLLABUS_PREDICATE = '(.title | tonumber) > 0';

const SYLLABUS_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Syllabus extends CardDef {
    @field title = contains(StringField);
  }
`;

type Grant = { operation: string; where?: unknown };
type Rule = { targetType: { module: string; name: string }; grants: Grant[] };

// Two rules name `Classroom`, so a grant in either one admits a read. The
// writes on `Classroom` are the named operations `rename` and
// `appendActivity`, granted outright, and a `delete` that rests on a
// predicate. Its `notifyParents` request outside the realm is granted
// outright too. `Bulletin` takes its plain writes outright. A `Syllabus` read
// rests on a predicate that throws for any title that is not a number.
const RULES: Rule[] = [
  {
    targetType: CLASSROOM,
    grants: [
      { operation: 'read', where: TEACHES },
      { operation: 'rename' },
      { operation: 'appendActivity' },
      { operation: 'notifyParents' },
      { operation: 'delete', where: TEACHES },
    ],
  },
  { targetType: CLASSROOM, grants: [{ operation: 'read', where: LEADS }] },
  {
    targetType: BULLETIN,
    grants: [
      { operation: 'read' },
      { operation: 'update' },
      { operation: 'delete' },
    ],
  },
  {
    targetType: SYLLABUS,
    grants: [{ operation: 'read', where: SYLLABUS_PREDICATE }],
  },
  {
    targetType: { module: `${EDUCATION}school`, name: 'Syllabus' },
    grants: [{ operation: 'update' }],
  },
];

function policyCard(rules: Rule[]) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { rules },
      meta: { adoptsFrom: REALM_POLICY },
    },
  });
}

function card(
  adoptsFrom: { module: string; name: string },
  attributes: Record<string, unknown>,
) {
  return JSON.stringify({
    data: { type: 'card', attributes, meta: { adoptsFrom } },
  });
}

function classroom(
  title: string,
  teacherIds: string[],
  leadTeacherIds: string[] = [],
  name = 'Classroom',
  students: string[] = [],
) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { title, teacherIds, leadTeacherIds },
      relationships: Object.fromEntries(
        students.map((student, index) => [
          `students.${index}`,
          { links: { self: `../students/${student}` } },
        ]),
      ),
      meta: { adoptsFrom: { module: '../classroom', name } },
    },
  });
}

function note(name: string) {
  return card(
    { module: rri('@cardstack/base/card-api'), name: 'CardDef' },
    { cardInfo: { name } },
  );
}

function envelope(...operations: unknown[]) {
  return JSON.stringify({ 'boxel:operations': operations });
}

function invoke(
  name: string,
  rest: {
    href?: string;
    data?: unknown;
    'boxel:target'?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return { op: 'invoke', 'boxel:name': name, ...rest };
}

const ROOM_204 = `${EDUCATION}classrooms/room-204`;
const ROOM_205 = `${EDUCATION}classrooms/room-205`;
const ROOM_206 = `${EDUCATION}classrooms/room-206`;
const HOMEROOM = `${EDUCATION}classrooms/homeroom-1`;
const BULLETIN_1 = `${EDUCATION}bulletins/b1`;
const NOTE = `${EDUCATION}note`;

module(basename(import.meta.filename), function (hooks) {
  let education: Realm;
  let org: Realm;
  let request: SuperTest<Test>;
  let server: Server;
  let db: PgAdapter;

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
    db = dbAdapter;
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_1'),
      realms: [
        {
          realmURL: new URL(EDUCATION),
          fileSystem: {
            'realm.json': realmConfigCardJSON({
              name: 'Education',
              policy: POLICY_CARD,
            }),
            'classroom.gts': CLASSROOM_MODULE,
            'bulletin.gts': BULLETIN_MODULE,
            'syllabus.gts': SYLLABUS_MODULE,
            'school.gts': SCHOOL_MODULE,
            'student.gts': STUDENT_MODULE,
            'students/ada.json': card(
              { module: '../student', name: 'Student' },
              { name: 'Ada', standing: 'honors' },
            ),
            'students/ben.json': card(
              { module: '../student', name: 'Student' },
              { name: 'Ben', standing: 'regular' },
            ),
            'classrooms/room-204.json': classroom(
              'Room 204',
              [TEACHER],
              [],
              'Classroom',
              ['ben'],
            ),
            'classrooms/room-205.json': classroom('Room 205', [COLLEAGUE]),
            'classrooms/room-206.json': classroom(
              'Room 206',
              [COLLEAGUE],
              [TEACHER],
            ),
            'classrooms/homeroom-1.json': classroom(
              'Homeroom 1',
              [TEACHER],
              [],
              'Homeroom',
            ),
            'bulletins/b1.json': card(
              { module: '../bulletin', name: 'Bulletin' },
              { body: 'Picture day is Friday' },
            ),
            'syllabi/algebra.json': card(
              { module: '../syllabus', name: 'Syllabus' },
              { title: ALGEBRA_TITLE },
            ),
            'syllabi/course-42.json': card(
              { module: '../syllabus', name: 'Syllabus' },
              { title: '42' },
            ),
            'note.json': note('An education note'),
          },
          permissions: {
            [ADMIN]: ['read', 'write', 'realm-owner'],
            [READER]: ['read'],
          },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/education.json': policyCard(RULES),
            'note.json': note('An org note'),
          },
          permissions: {
            [ORG_ADMIN]: ['read', 'write', 'realm-owner'],
          },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
    });
    server = result.testRealmHttpServer;
    request = supertest(server);
    education = result.realms.find((realm) => realm.url === EDUCATION)!;
    org = result.realms.find((realm) => realm.url === ORG)!;
  }

  async function stop() {
    for (let realm of [education, org]) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(server);
    resetCatalogRealms();
  }

  // Every realm `start` brings up is indexed once, into a template database
  // each test starts from, rather than from scratch before each test.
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
      await start({ dbAdapter, publisher, runner });
    },
    afterEach: stop,
  });

  function bearer(
    user: string,
    permissions: Parameters<typeof createJWT>[2] = [],
  ) {
    return `Bearer ${createJWT(education, user, permissions)}`;
  }

  const AUTH = {
    admin: () => bearer(ADMIN, ['read', 'write', 'realm-owner']),
    reader: () => bearer(READER, ['read']),
    teacher: () => bearer(TEACHER),
  };

  function path(url: string) {
    return new URL(url).pathname;
  }

  function getCard(url: string, auth?: string) {
    let req = request.get(path(url)).set('Accept', SupportedMimeType.CardJson);
    return auth ? req.set('Authorization', auth) : req;
  }

  function operations(
    realm: string,
    auth: string | undefined,
    ...entries: unknown[]
  ) {
    let req = request
      .post(`${path(realm)}_operations`)
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations);
    return (auth ? req.set('Authorization', auth) : req).send(
      envelope(...entries),
    );
  }

  function errorOf(response: Response) {
    return (
      JSON.parse(response.text) as {
        errors: {
          status: number;
          code: string;
          title: string;
          detail: string;
        }[];
      }
    ).errors[0];
  }

  function isEnvelope(response: Response) {
    return (response.get('content-type') ?? '').startsWith(
      SupportedMimeType.BoxelOperations,
    );
  }

  // The gate's refusal to a caller who may read the realm. Such a caller
  // reaches the gate only by writing.
  function assertNotPermitted(
    assert: Assert,
    response: Response,
    label: string,
  ) {
    assert.strictEqual(response.status, 403, `${label}: status`);
    assert.strictEqual(
      errorOf(response).code,
      'operation-not-permitted',
      `${label}: the gate's refusal`,
    );
  }

  // The gate's refusal to a caller who may not read the realm, on either
  // transport: they are told nothing is there. The envelope carries it as the
  // batch's error, and the card+json read as its not-found answer.
  function assertNotThere(assert: Assert, response: Response, label: string) {
    assert.strictEqual(response.status, 404, `${label}: status`);
    assert.false(
      /not permitted/.test(response.text),
      `${label}: nothing says the gate refused`,
    );
    if (isEnvelope(response)) {
      let { code, detail } = errorOf(response);
      assert.deepEqual(
        { code, detail },
        { code: 'target-not-found', detail: 'no such target' },
        `${label}: the not-found every such refusal carries`,
      );
    }
  }

  async function titleOf(url: string) {
    let response = await getCard(url, AUTH.admin());
    return response.status === 200
      ? (response.body as { data: { attributes: { title?: string } } }).data
          .attributes.title
      : response.status;
  }

  function gateStats() {
    return education.__testOnlyPolicyGateStats();
  }

  async function pointAt(card: string | null) {
    await education.write(
      'realm.json',
      realmConfigCardJSON({ name: 'Education', policy: card }),
    );
    await education.indexing();
  }

  module('ordering', function () {
    test('a caller the realm ACL allows never loads the policy or evaluates a predicate', async function (assert) {
      let etag = (await getCard(ROOM_204, AUTH.admin())).get('etag');
      assert.ok(etag, 'the admin read carries a validator');
      assert.strictEqual(
        (await getCard(ROOM_204, AUTH.admin()).set('If-None-Match', etag!))
          .status,
        304,
        'a conditional read by the admin is answered from the validator',
      );
      assert.strictEqual(
        (await getCard(ROOM_205, AUTH.reader())).status,
        200,
        'a reader reads a classroom they do not teach',
      );
      let batch = await operations(
        EDUCATION,
        AUTH.admin(),
        invoke('read', { href: ROOM_205 }),
        invoke('rename', { href: ROOM_205, data: { title: 'Room 205B' } }),
        invoke('delete', { href: BULLETIN_1 }),
      );
      assert.strictEqual(batch.status, 200, 'the admin batch commits');
      assert.deepEqual(
        gateStats(),
        {
          policyLoads: 0,
          predicateEvaluations: 0,
          pendingDischarges: 0,
          definitionLookups: 0,
          snapshotReads: 0,
          ancestorDefinitionReads: 0,
          lockedTypeReads: 0,
        },
        'the gate did nothing for any of them',
      );
      assert.strictEqual(
        education.__testOnlyPolicyCacheStats().compiles,
        0,
        'and the policy was never compiled',
      );
    });

    test('a caller the realm ACL declines reaches the policy', async function (assert) {
      assert.strictEqual(
        (await getCard(ROOM_204, AUTH.teacher())).status,
        200,
        'the teacher reads their own classroom',
      );
      assert.deepEqual(
        gateStats(),
        {
          policyLoads: 1,
          predicateEvaluations: 1,
          pendingDischarges: 0,
          definitionLookups: 0,
          snapshotReads: 0,
          ancestorDefinitionReads: 2,
          lockedTypeReads: 0,
        },
        'through one policy load and one predicate',
      );
    });
  });

  module('grant semantics', function () {
    test('a grant in any matching rule admits the invocation', async function (assert) {
      let response = await getCard(ROOM_206, AUTH.teacher());
      assert.strictEqual(
        response.status,
        200,
        'the teacher leads the classroom, which the second rule grants',
      );
      assert.strictEqual(
        (response.body as { data: { attributes: { title: string } } }).data
          .attributes.title,
        'Room 206',
      );
    });

    test('a rule on a type applies to the types that descend from it', async function (assert) {
      assert.strictEqual(
        (await getCard(HOMEROOM, AUTH.teacher())).status,
        200,
        'the Classroom rule admits a read of a Homeroom',
      );
    });

    test('a rule for one type never admits another', async function (assert) {
      assertNotThere(
        assert,
        await getCard(NOTE, AUTH.teacher()),
        'a read of a card no rule names',
      );
      assertNotPermitted(
        assert,
        await operations(
          EDUCATION,
          AUTH.reader(),
          invoke('update', {
            href: NOTE,
            data: {
              type: 'card',
              attributes: { cardInfo: { name: 'Renamed' } },
              meta: {
                adoptsFrom: {
                  module: rri('@cardstack/base/card-api'),
                  name: 'CardDef',
                },
              },
            },
          }),
        ),
        'an update of a card no rule names, though Bulletin grants update',
      );
    });

    test('a refusal says the same thing whether the card exists or not', async function (assert) {
      let denied = await getCard(ROOM_205, AUTH.teacher());
      let missing = await getCard(
        `${EDUCATION}classrooms/room-999`,
        AUTH.teacher(),
      );
      assert.strictEqual(denied.status, 404);
      assert.strictEqual(missing.status, 404);
      assert.strictEqual(
        denied.text.replaceAll('room-205', 'room-999'),
        missing.text,
        'the two bodies differ only in the URL the caller named',
      );
    });

    test('a refusal says nothing about what a card’s type declares', async function (assert) {
      // `archive` is declared on Classroom and granted to nobody. A Note
      // declares no such operation, and room-999 does not exist. Answered as
      // the resolution's own refusals, the three would tell a caller which
      // URLs hold a card whose type declares `archive`.
      let refusals = await Promise.all(
        [ROOM_205, NOTE, `${EDUCATION}classrooms/room-999`].map(
          async (href) => {
            let response = await operations(
              EDUCATION,
              AUTH.teacher(),
              invoke('archive', { href }),
            );
            return {
              status: response.status,
              body: response.text.replaceAll(href, '<href>'),
            };
          },
        ),
      );
      assert.strictEqual(refusals[0].status, 404);
      assert.deepEqual(
        refusals[1],
        refusals[0],
        'a card whose type declares no such operation',
      );
      assert.deepEqual(refusals[2], refusals[0], 'a card that does not exist');
    });

    test('a rule may name its type through a module that re-exports it', async function (assert) {
      let response = await operations(
        EDUCATION,
        AUTH.reader(),
        invoke('update', {
          href: `${EDUCATION}syllabi/algebra`,
          data: {
            type: 'card',
            attributes: { title: 'Algebra II' },
            meta: { adoptsFrom: adoptsFrom(SYLLABUS) },
          },
        }),
      );
      assert.strictEqual(
        response.status,
        200,
        'the rule names Syllabus through the school module',
      );
      assert.strictEqual(
        await titleOf(`${EDUCATION}syllabi/algebra`),
        'Algebra II',
      );
    });
  });

  module('per lane', function () {
    test('read: coarse-allowed, policy-allowed and policy-denied', async function (assert) {
      assert.strictEqual((await getCard(ROOM_205, AUTH.admin())).status, 200);
      let own = await getCard(ROOM_204, AUTH.teacher());
      assert.strictEqual(own.status, 200, 'a teacher reads their classroom');
      assert.strictEqual(
        (own.body as { data: { attributes: { title: string } } }).data
          .attributes.title,
        'Room 204',
      );
      assert.true(
        (own.get('cache-control') ?? '').startsWith('private'),
        'and no shared cache may keep it',
      );
      let denied = await getCard(ROOM_205, AUTH.teacher());
      assert.strictEqual(denied.status, 404, 'but not a colleague’s');
      assert.false(
        denied.text.includes('Room 205'),
        'and the refusal carries nothing of the card',
      );

      let batch = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('read', { href: ROOM_204 }),
      );
      assert.strictEqual(batch.status, 200, 'the envelope admits the read');
      assert.true(batch.text.includes('Room 204'));
      assertNotThere(
        assert,
        await operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('read', { href: ROOM_205 }),
        ),
        'the envelope refuses a colleague’s classroom',
      );
    });

    test('a failed render changes nothing about what the policy admits', async function (assert) {
      // A render failure leaves the card's index row, and so the adoption
      // chain the gate matches rules against, as its index visit wrote it.
      await db.execute(
        `UPDATE prerendered_html
         SET error_doc = '{"status":500,"message":"render timed out","additionalErrors":null}'::jsonb
         WHERE url IN ($1, $2) AND type = 'instance'`,
        { bind: [`${ROOM_204}.json`, `${ROOM_205}.json`] },
      );

      let own = await getCard(ROOM_204, AUTH.teacher());
      assert.strictEqual(own.status, 200, 'a teacher reads their classroom');
      let body = own.body as {
        data: { attributes: { title: string } };
        meta?: { renderError?: { message: string } };
      };
      assert.strictEqual(body.data.attributes.title, 'Room 204');
      assert.strictEqual(
        body.meta?.renderError?.message,
        'render timed out',
        'with the render failure reported beside its data',
      );
      assert.strictEqual(
        (await getCard(ROOM_205, AUTH.teacher())).status,
        404,
        'but still not a colleague’s',
      );
    });

    test('a conditional read never answers from the validator or another caller’s assembly', async function (assert) {
      let etag = (await getCard(ROOM_205, AUTH.admin())).get('etag');
      assert.ok(etag);
      assert.strictEqual(
        (await getCard(ROOM_205, AUTH.teacher()).set('If-None-Match', etag!))
          .status,
        404,
        'a denied caller holding a current validator is refused, not told it is current',
      );
      let own = (await getCard(ROOM_204, AUTH.admin())).get('etag');
      assert.strictEqual(
        (await getCard(ROOM_204, AUTH.teacher()).set('If-None-Match', own!))
          .status,
        200,
        'an admitted caller is sent the card, since only the read decides',
      );
    });

    test('update and delete: coarse-allowed, policy-allowed and policy-denied', async function (assert) {
      let update = (body: string) =>
        invoke('update', {
          href: BULLETIN_1,
          data: {
            type: 'card',
            attributes: { body },
            meta: { adoptsFrom: adoptsFrom(BULLETIN) },
          },
        });
      assert.strictEqual(
        (await operations(EDUCATION, AUTH.admin(), update('By the admin')))
          .status,
        200,
      );
      let granted = await operations(
        EDUCATION,
        AUTH.reader(),
        update('By a reader'),
      );
      assert.strictEqual(granted.status, 200, 'the grant admits the update');
      let body = await getCard(BULLETIN_1, AUTH.admin());
      assert.strictEqual(
        (body.body as { data: { attributes: { body: string } } }).data
          .attributes.body,
        'By a reader',
      );

      assertNotThere(
        assert,
        await operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('update', {
            href: ROOM_204,
            data: {
              type: 'card',
              attributes: { title: 'Mine now' },
              meta: { adoptsFrom: adoptsFrom(CLASSROOM) },
            },
          }),
        ),
        'no rule grants update on a classroom',
      );
      assert.strictEqual(await titleOf(ROOM_204), 'Room 204');

      assert.strictEqual(
        (
          await operations(
            EDUCATION,
            AUTH.reader(),
            invoke('delete', { href: BULLETIN_1 }),
          )
        ).status,
        200,
        'the grant admits the delete',
      );
      assert.strictEqual(
        (await getCard(BULLETIN_1, AUTH.admin())).status,
        404,
        'and the bulletin is gone',
      );
      assert.strictEqual(
        (
          await operations(
            EDUCATION,
            AUTH.admin(),
            invoke('delete', { href: ROOM_205 }),
          )
        ).status,
        200,
        'the admin deletes without a grant',
      );
    });

    test('a write whose predicate does not hold refuses its batch with nothing written', async function (assert) {
      let response = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('rename', { href: HOMEROOM, data: { title: 'Renamed' } }),
        invoke('delete', { href: ROOM_205 }),
      );
      assertNotThere(assert, response, 'the delete of a classroom not taught');
      assert.strictEqual(
        await titleOf(ROOM_205),
        'Room 205',
        'the classroom is still there',
      );
      assert.strictEqual(
        await titleOf(HOMEROOM),
        'Homeroom 1',
        'and the rename in the same batch did not land',
      );
      assert.strictEqual(
        gateStats().pendingDischarges,
        1,
        'the write’s predicate was decided under the write lock',
      );
    });

    test('the gate records a pending decision for a write that rests on a predicate', async function (assert) {
      let core = education.operationCore;
      let scope = () =>
        newOperationScope(core, {
          caller: scopeCallerFor(TEACHER),
          coarseDeclined: 'all',
        });
      let target = { kind: 'instance' as const, url: ROOM_204 };
      let { definition, decision } = await resolveGatedOperation(
        core,
        target,
        'delete',
        scope(),
      );
      assert.strictEqual(definition.base, 'delete');
      assert.strictEqual(decision.kind, 'pending');
      if (decision.kind === 'pending') {
        assert.deepEqual(
          decision.grants.map(({ policyRule, grant }) => ({
            type: policyRule.targetType.name,
            operation: grant.operation,
            where: grant.where?.canonical,
          })),
          [{ type: 'Classroom', operation: 'delete', where: TEACHES }],
          'naming the rule, the grant and the predicate still to run',
        );
      }
      await assert.rejects(
        resolveOperation(core, target, 'delete', scope()),
        /operation-not-permitted/,
        'a caller that carries no pending decision to a lock is refused',
      );
      let read = await resolveGatedOperation(core, target, 'read', scope());
      assert.strictEqual(
        read.decision.kind,
        'granted',
        'a read is decided outright',
      );
    });

    test('transform and a named operation: coarse-allowed, policy-allowed and policy-denied', async function (assert) {
      assert.strictEqual(
        (
          await operations(
            EDUCATION,
            AUTH.admin(),
            invoke('archive', { href: ROOM_205 }),
          )
        ).status,
        200,
      );
      assert.strictEqual(await titleOf(ROOM_205), 'Archived');

      let renamed = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('rename', { href: ROOM_204, data: { title: 'Room 204B' } }),
      );
      assert.strictEqual(renamed.status, 200, 'the grant admits rename');
      assert.strictEqual(await titleOf(ROOM_204), 'Room 204B');

      let appended = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('appendActivity', {
          href: ROOM_204,
          data: { note: 'Field trip' },
        }),
      );
      assert.strictEqual(
        appended.status,
        200,
        'the grant admits appendActivity',
      );
      let activity = (
        JSON.parse(appended.text) as {
          'atomic:results': { data: { id: string } }[];
        }
      )['atomic:results'][0].data.id;
      let created = await getCard(activity, AUTH.admin());
      assert.deepEqual(
        (created.body as { data: { attributes: Record<string, unknown> } }).data
          .attributes.author,
        TEACHER,
        'the activity it creates carries the teacher as its author',
      );

      assertNotThere(
        assert,
        await operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('archive', { href: ROOM_204 }),
        ),
        'no grant names archive',
      );
      assert.strictEqual(await titleOf(ROOM_204), 'Room 204B');
    });

    test('a grant on a named operation does not grant the base it is built on', async function (assert) {
      assertNotThere(
        assert,
        await operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('transform', { href: ROOM_204 }),
        ),
        'rename and appendActivity are granted, and a raw transform is not',
      );
    });
  });

  module('fail closed', function () {
    test('a predicate that throws refuses as a card that is not there is refused', async function (assert) {
      const ALGEBRA = `${EDUCATION}syllabi/algebra`;
      const GEOMETRY = `${EDUCATION}syllabi/geometry`;
      assert.strictEqual(
        (await getCard(`${EDUCATION}syllabi/course-42`, AUTH.teacher())).status,
        200,
        'the predicate holds where it can be evaluated',
      );
      // The teacher may not read the realm, so the fault reaches them as the
      // answer for a syllabus that does not exist.
      let thrown!: Response;
      let missing!: Response;
      let thrownBatch!: Response;
      let missingBatch!: Response;
      let warnings = await policyWarningsDuring(async () => {
        thrown = await getCard(ALGEBRA, AUTH.teacher());
        missing = await getCard(GEOMETRY, AUTH.teacher());
        thrownBatch = await operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('read', { href: ALGEBRA }),
        );
        missingBatch = await operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('read', { href: GEOMETRY }),
        );
      });
      assert.strictEqual(
        thrown.status,
        404,
        'a card+json read where it throws',
      );
      assert.strictEqual(
        thrown.text.replaceAll('algebra', 'geometry'),
        missing.text,
        'is the same body as a card that is not there, but for the URL',
      );
      assert.strictEqual(thrownBatch.status, 404, 'as is an envelope read');
      assert.strictEqual(
        thrownBatch.text,
        missingBatch.text,
        'whose body is the same, byte for byte',
      );
      let faults = warnings.filter((line) =>
        line.includes('threw while deciding'),
      );
      assert.strictEqual(
        faults.length,
        1,
        'the throw is logged once, however many reads it refuses',
      );
      let fault = faults[0] ?? '';
      assert.true(
        fault.includes(`the policy of realm ${EDUCATION} `),
        `the line names the realm: ${fault}`,
      );
      assert.true(
        fault.includes(`whether ${TEACHER} may invoke`),
        'the caller',
      );
      assert.true(
        fault.includes(`"read" on ${ALGEBRA}`),
        'the operation and the card the predicate threw on',
      );
      assert.true(
        fault.includes(`the grant at rules[3].grants[0] of ${POLICY_CARD}`),
        'and where the predicate is in the policy card',
      );
      assert.true(
        fault.includes('BxlTransformError (evaluate)'),
        'with the kind of error it threw',
      );
      assert.false(
        fault.includes('7f3c-quoted-nowhere'),
        'the line quotes none of the stored card',
      );
      assert.false(
        fault.includes(SYLLABUS_PREDICATE),
        'nor the predicate source',
      );
      assert.false(fault.includes('tonumber'), 'nor any part of it');
      assert.strictEqual(
        gateStats().predicateEvaluations,
        3,
        'the throwing predicate was evaluated each time',
      );
      assert.strictEqual(
        education.__testOnlyPolicyPredicatePreparations(),
        1,
        'and prepared once',
      );
    });

    test('a predicate reads the realm’s settings for a card whose realmConfig field links to its realm’s config', async function (assert) {
      const DESK = `${EDUCATION}desks/one`;
      await education.write(
        'desk.gts',
        `
        import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { RealmConfig } from "@cardstack/base/realm-config";
        export class Desk extends CardDef {
          @field label = contains(StringField);
          @field realmConfig = linksTo(() => RealmConfig, { ownRealm: true });
        }
      `,
      );
      await education.write(
        'desks/one.json',
        card({ module: '../desk', name: 'Desk' }, { label: 'Front desk' }),
      );
      await org.write(
        'policies/desks.json',
        policyCard([
          ...RULES,
          {
            targetType: { module: `${EDUCATION}desk`, name: 'Desk' },
            grants: [
              {
                operation: 'read',
                where: 'realmConfig("approver") == actor()',
              },
            ],
          },
        ]),
      );
      await org.indexing();
      await education.write(
        'realm.json',
        realmConfigCardJSON({
          name: 'Education',
          policy: `${ORG}policies/desks`,
          config: { approver: TEACHER },
        }),
      );
      await education.indexing();

      let granted = await getCard(DESK, AUTH.teacher());
      assert.strictEqual(granted.status, 200, 'the approver is let in');
      assertNotThere(
        assert,
        await getCard(DESK, bearer(COLLEAGUE)),
        'and nobody else is',
      );
    });

    test('a realm whose settings cannot be read fails the gate, and no predicate is blamed for it', async function (assert) {
      const ADA = `${EDUCATION}students/ada`;
      const BEN = `${EDUCATION}students/ben`;
      // The first grant reads the realm's settings. The second admits an
      // honors student without reading them, so Ada is admitted by it alone
      // once the settings cannot be read, and Ben by nothing. The third throws
      // for any name that is not a number, so for Ben a predicate's fault and
      // the realm's failure meet in one decision.
      await org.write(
        'policies/configured.json',
        policyCard([
          ...RULES,
          {
            targetType: STUDENT,
            grants: [
              {
                operation: 'read',
                where: 'realmConfig("approver") == actor()',
              },
              { operation: 'read', where: '.standing == "honors"' },
              { operation: 'read', where: '(.name | tonumber) > 0' },
            ],
          },
        ]),
      );
      await org.indexing();
      await education.write(
        'realm.json',
        realmConfigCardJSON({
          name: 'Education',
          policy: `${ORG}policies/configured`,
          config: { approver: TEACHER },
        }),
      );
      await education.indexing();
      assert.strictEqual(
        (await getCard(BEN, AUTH.teacher())).status,
        200,
        'the predicate that reads the settings holds while they can be read',
      );

      let decisions: PolicyDecisionEvent[] = [];
      let readSettings = education.getRealmConfig;
      education.getRealmConfig = async () => {
        throw new Error('the realm’s settings could not be read');
      };
      setPolicyDecisionSink((event) => decisions.push(event));
      let card!: Response;
      let batch!: Response;
      let admitted!: Response;
      let warnings: string[];
      try {
        warnings = await policyWarningsDuring(async () => {
          card = await getCard(BEN, AUTH.teacher());
          batch = await operations(
            EDUCATION,
            AUTH.teacher(),
            invoke('read', { href: BEN }),
          );
          admitted = await getCard(ADA, AUTH.teacher());
        });
      } finally {
        setPolicyDecisionSink(undefined);
        education.getRealmConfig = readSettings;
      }

      assert.strictEqual(
        card.status,
        500,
        'a card+json read is a 500, not the 404 a predicate fault gives a caller who may not read the realm, though a predicate did throw',
      );
      assert.strictEqual(batch.status, 500, 'as is an envelope read');
      assert.strictEqual(
        admitted.status,
        200,
        'a later grant that holds still admits, as grants union',
      );
      let configured = `rules[${RULES.length}]`;
      let faults = warnings.filter((line) =>
        line.includes('threw while deciding'),
      );
      assert.deepEqual(
        faults.filter((line) => line.includes(`${configured}.grants[0]`)),
        [],
        'the grant that reads the settings is not logged as having thrown',
      );
      assert.strictEqual(
        faults.filter((line) => line.includes(`${configured}.grants[2]`))
          .length,
        1,
        'the grant that did throw is',
      );
      assert.deepEqual(
        decisions
          .filter((decision) => decision.operation === 'read')
          .map(({ outcome, reason, grant }) => ({ outcome, reason, grant })),
        [
          { outcome: 'error', reason: 'gate-failed', grant: null },
          { outcome: 'error', reason: 'gate-failed', grant: null },
          {
            outcome: 'allow',
            reason: 'granted',
            grant: `${configured}.grants[1]`,
          },
        ],
        'each decision records the gate failing, not a predicate throwing',
      );
    });

    test('a policy the realm cannot load is a 500, whether the target exists or not', async function (assert) {
      await pointAt(`${ORG}policies/nowhere`);
      let own = await getCard(ROOM_204, AUTH.teacher());
      let missing = await getCard(
        `${EDUCATION}classrooms/room-999`,
        AUTH.teacher(),
      );
      assert.strictEqual(own.status, 500, 'the teacher’s own classroom');
      assert.strictEqual(missing.status, 500, 'and one that does not exist');
      assert.strictEqual(
        own.text.replaceAll('room-204', 'room-999'),
        missing.text,
        'the two bodies differ only in the URL the caller named',
      );
      let batch = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('read', { href: `${EDUCATION}classrooms/room-999` }),
      );
      assert.strictEqual(batch.status, 500, 'the envelope says the same');
      assert.strictEqual(errorOf(batch).code, 'internal-error');
      let described = (title: string) =>
        operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('read', {
            'boxel:target': {
              query: { 'item.on': CLASSROOM, eq: { 'item.title': title } },
            },
          }),
        );
      let found = await described('Room 204');
      let foundNothing = await described('Room 999');
      assert.strictEqual(
        found.status,
        500,
        'as does a target described by a query',
      );
      assert.strictEqual(
        found.text,
        foundNothing.text,
        'whether or not the query would match a card',
      );
      let write = await operations(
        EDUCATION,
        AUTH.reader(),
        invoke('delete', { href: BULLETIN_1 }),
      );
      assert.strictEqual(
        write.status,
        500,
        'as it does to a reader’s write, which a grant admitted before',
      );
      assert.strictEqual(
        (await getCard(BULLETIN_1, AUTH.admin())).status,
        200,
        'and nothing was deleted',
      );
      let compiled = await education.getCompiledPolicy();
      assert.deepEqual(
        compiled?.issues.map((issue) => issue.code),
        ['policy-card-missing'],
      );
    });

    test('the compile warning names each issue by where it is and its code, not by its message', async function (assert) {
      const MARKER = 'e21a-quoted-nowhere';
      await org.write(
        'broken-definition.gts',
        `throw new Error('the definition fails to load: ${MARKER}');`,
      );
      await org.write(
        'policies/broken.json',
        card({ module: '../broken-definition', name: 'Nothing' }, {}),
      );
      await org.indexing();
      let warnings = await policyWarningsDuring(async () => {
        await pointAt(`${ORG}policies/broken`);
        await getCard(ROOM_204, AUTH.teacher());
      });
      let issues = (await education.getCompiledPolicy())?.issues ?? [];
      assert.deepEqual(
        issues.map((issue) => issue.code),
        ['policy-card-unloadable'],
      );
      assert.true(
        issues[0]?.message.includes(MARKER),
        `the issue's message quotes the card's index error: ${issues[0]?.message}`,
      );
      let compiledWith = warnings.filter((line) =>
        line.includes(`the policy ${ORG}policies/broken compiled with issues`),
      );
      assert.strictEqual(compiledWith.length, 1, 'the compile is logged');
      assert.true(
        compiledWith[0]?.includes('(card): policy-card-unloadable'),
        `the line names the issue by its place and code: ${compiledWith[0]}`,
      );
      assert.false(
        compiledWith[0]?.includes(MARKER),
        'and does not quote its message',
      );
    });

    test('a target described by a query finds nothing a `query` grant does not admit, whatever the entry’s own operation is granted', async function (assert) {
      assert.strictEqual(
        (await getCard(ROOM_204, AUTH.teacher())).status,
        200,
        'the teacher’s read of the classroom is granted',
      );
      let response = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('read', {
          'boxel:target': {
            query: {
              'item.on': CLASSROOM,
              eq: { 'item.title': 'Room 204' },
            },
          },
        }),
      );
      assert.strictEqual(response.status, 400, 'HTTP 400 status');
      assert.strictEqual(errorOf(response).code, 'invalid-params');
      assert.true(
        errorOf(response).detail.includes('matched no card'),
        `the query, which no grant admits, found nothing to read: ${errorOf(response).detail}`,
      );
    });
  });

  module('row reach', function () {
    test('a granted read serves the card’s whole representation, its links and query-backed fields included', async function (assert) {
      // A grant admits the invocation, and the read then assembles the card as
      // it does for anyone. So a grant on Classroom reaches the students the
      // classroom links to, and those its query-backed field finds, though no
      // rule names Student.
      let response = await getCard(ROOM_204, AUTH.teacher());
      assert.strictEqual(response.status, 200);
      let included = (
        (response.body as { included?: { id: string }[] }).included ?? []
      ).map((resource) => resource.id);
      assert.true(
        included.some((id) => id.endsWith('/students/ben')),
        'the student the classroom links to',
      );
      assert.true(
        included.some((id) => id.endsWith('/students/ada')),
        'and the student its query-backed field finds',
      );
      assertNotThere(
        assert,
        await getCard(`${EDUCATION}students/ben`, AUTH.teacher()),
        'though no rule admits a read of the student itself',
      );
    });

    module('an ownRealm link', function () {
      const DESK_TYPE = { module: `${EDUCATION}desk`, name: 'Desk' };
      const FRONT = `${EDUCATION}desks/front`;
      const BACK = `${EDUCATION}desks/back`;
      const LAMP = `${EDUCATION}lamps/reading`;
      const CONFIG = `${EDUCATION}realm`;

      let deskModule = (name: string) => `
        import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { RealmConfig } from "@cardstack/base/realm-config";
        export class ${name} extends CardDef {
          @field place = contains(StringField);
          @field next = linksTo(() => CardDef);
          @field realmConfig = linksTo(() => RealmConfig, { ownRealm: true });
        }
      `;

      // The front desk, which the policy lets a teacher read and edit, links
      // to the back desk, which it doesn't. That one links to a lamp whose
      // type the Org realm defines.
      async function writeDesks() {
        await insertPermissions(db, new URL(ORG), { [ADMIN]: ['read'] });
        await org.write('lamp.gts', deskModule('Lamp'));
        await org.write(
          'policies/desks.json',
          policyCard([
            {
              targetType: DESK_TYPE,
              grants: ['read', 'query', 'update'].map((operation) => ({
                operation,
                where: '.place == "Front"',
              })),
            },
          ]),
        );
        await org.indexing();

        let place = (
          type: { module: string; name: string },
          at: string,
          next?: string,
        ) => {
          let doc = JSON.parse(card(type, { place: at }));
          doc.data.relationships = next
            ? { next: { links: { self: next } } }
            : {};
          return JSON.stringify(doc);
        };
        let desk = { module: '../desk', name: 'Desk' };
        await education.write('desk.gts', deskModule('Desk'));
        await education.write(
          'lamps/reading.json',
          place({ module: `${ORG}lamp`, name: 'Lamp' }, 'Lamp'),
        );
        await education.write(
          'desks/back.json',
          place(desk, 'Back', '../lamps/reading'),
        );
        await education.write(
          'desks/front.json',
          place(desk, 'Front', './back'),
        );
        await education.write(
          'realm.json',
          realmConfigCardJSON({
            name: 'Education',
            policy: `${ORG}policies/desks`,
            config: { approver: 'a-private-setting' },
          }),
        );
        await education.indexing();
      }

      type Who = 'admin' | 'teacher';

      function search(
        url: string,
        auth: string,
        { item = 'item', prerender = false } = {},
      ) {
        let req = request
          .post(url)
          .set('Accept', SupportedMimeType.CardJson)
          .set('Content-Type', 'application/json')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Authorization', auth);
        if (prerender) {
          req = req.set(DURING_PRERENDER_HEADER, '1');
        }
        return req.send({
          filter: { 'item.on': DESK_TYPE, eq: { 'item.place': 'Front' } },
          fields: { entry: [item] },
          realms: [EDUCATION],
        });
      }

      // The routes that send the cards a card links to along with it.
      const ROUTES_WITH_LINKS: [string, (who: Who) => Promise<Response>][] = [
        ['card read', async (who) => await getCard(FRONT, AUTH[who]())],
        [
          'operations read',
          async (who) =>
            await operations(
              EDUCATION,
              AUTH[who](),
              invoke('read', { href: FRONT }),
            ),
        ],
        [
          'realm search',
          async (who) => await search(`${path(EDUCATION)}_search`, AUTH[who]()),
        ],
        [
          'federated search',
          async (who) => {
            let user = who === 'admin' ? ADMIN : TEACHER;
            return await search(
              '/_federated-search',
              `Bearer ${createRealmServerJWT(
                { user, sessionRoom: `session-room-${user}` },
                realmSecretSeed,
              )}`,
            );
          },
        ],
      ];

      async function assertConfigWithheld(assert: Assert) {
        for (let [label, send] of ROUTES_WITH_LINKS) {
          // The admin's first, so a response kept for them could reach the
          // teacher.
          let admin = await send('admin');
          assert.strictEqual(
            admin.status,
            200,
            `${label}: the admin is served`,
          );
          assert.true(
            admin.text.includes('a-private-setting'),
            `${label}: the admin is sent the config the link leads to`,
          );
          let teacher = await send('teacher');
          assert.strictEqual(
            teacher.status,
            200,
            `${label}: the teacher is served`,
          );
          for (let linked of ['Back', 'Lamp']) {
            assert.true(
              teacher.text.includes(`"${linked}"`),
              `${label}: the teacher is sent the linked card ${linked}`,
            );
          }
          assert.false(
            teacher.text.includes('a-private-setting'),
            `${label}: and none of the config`,
          );
          assert.false(
            /"realmConfig"\s*:/.test(teacher.text),
            `${label}: nor a link to it, on any card`,
          );
        }
      }

      test('sends a caller only the policy admits nothing of the realm’s config', async function (assert) {
        await writeDesks();
        await assertConfigWithheld(assert);
        for (let url of [BACK, LAMP, CONFIG]) {
          assert.strictEqual(
            (await getCard(url, AUTH.teacher())).status,
            404,
            `no grant admits a read of ${url}`,
          );
        }
      });

      test('is withheld from a card whose type can no longer be looked up', async function (assert) {
        await writeDesks();
        await org.delete('lamp.gts');
        await org.indexing();
        await assertConfigWithheld(assert);
      });

      test('is left out of answers that send no linked cards', async function (assert) {
        await writeDesks();
        let searchURL = `${path(EDUCATION)}_search`;
        let routes: [string, (who: Who) => Promise<Response>][] = [
          [
            'a prerender’s search',
            async (who) =>
              await search(searchURL, AUTH[who](), { prerender: true }),
          ],
          [
            'a search for the field',
            async (who) =>
              await search(searchURL, AUTH[who](), {
                item: 'item.realmConfig',
              }),
          ],
          [
            'a patch',
            async (who) =>
              await request
                .patch(path(FRONT))
                .set('Accept', SupportedMimeType.CardJson)
                .set('Authorization', AUTH[who]())
                .send({
                  data: {
                    type: 'card',
                    attributes: { cardInfo: { summary: `Seen by the ${who}` } },
                    meta: { adoptsFrom: adoptsFrom(DESK_TYPE) },
                  },
                }),
          ],
        ];
        for (let [label, send] of routes) {
          let admin = await send('admin');
          assert.strictEqual(
            admin.status,
            200,
            `${label}: the admin is served`,
          );
          assert.true(
            /"realmConfig"\s*:/.test(admin.text),
            `${label}: the admin is sent the link`,
          );
          let teacher = await send('teacher');
          assert.strictEqual(
            teacher.status,
            200,
            `${label}: the teacher is served`,
          );
          assert.true(
            teacher.text.includes(FRONT),
            `${label}: the teacher is sent the desk`,
          );
          assert.false(
            /"realmConfig"\s*:/.test(teacher.text),
            `${label}: without the link`,
          );
        }
      });
    });
  });

  module('a caller the ACL lets read', function () {
    test('keeps the ACL’s answer for every read in a batch that writes', async function (assert) {
      let batch = await operations(
        EDUCATION,
        AUTH.reader(),
        invoke('read', { href: ROOM_205 }),
        invoke('update', {
          href: BULLETIN_1,
          data: {
            type: 'card',
            attributes: { body: 'Posted by a reader' },
            meta: { adoptsFrom: adoptsFrom(BULLETIN) },
          },
        }),
      );
      assert.strictEqual(
        batch.status,
        200,
        'the read needs no grant, and the policy grants the update',
      );
      assert.true(batch.text.includes('Room 205'));
      assert.strictEqual(
        gateStats().predicateEvaluations,
        0,
        'and no read predicate was evaluated for the read',
      );
    });
  });

  module('HEAD', function () {
    test('a policy-granted HEAD carries the headers its GET would', async function (assert) {
      let own = await request
        .head(path(ROOM_204))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(own.status, 200);
      assert.ok(own.get('etag'), 'the card’s validator');
      assert.true(
        (own.get('content-type') ?? '').startsWith(SupportedMimeType.CardJson),
        'and its media type',
      );
      let denied = await request
        .head(path(ROOM_205))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(denied.status, 200, 'a denied HEAD is discovery');
      assert.notOk(denied.get('etag'), 'with no card headers');
      let missing = await request
        .head(path(`${EDUCATION}classrooms/room-999`))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher());
      let headersOf = (response: Response) =>
        Object.entries(response.headers as Record<string, string>)
          .filter(([name]) => name !== 'date')
          .sort(([a], [b]) => a.localeCompare(b));
      assert.strictEqual(missing.status, denied.status, 'a missing card too');
      assert.deepEqual(
        headersOf(missing),
        headersOf(denied),
        'with the same headers as the card the gate refused',
      );
      let thrown = await request
        .head(path(`${EDUCATION}syllabi/algebra`))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(
        thrown.status,
        missing.status,
        'a card whose predicate throws too',
      );
      assert.deepEqual(
        headersOf(thrown),
        headersOf(missing),
        'with the same headers as a card that is not there',
      );
    });

    test('a HEAD the policy would grant is answered by discovery once the realm is archived', async function (assert) {
      let headersOf = (response: Response) =>
        Object.entries(response.headers as Record<string, string>)
          .filter(([name]) => name !== 'date')
          .sort(([a], [b]) => a.localeCompare(b));
      let denied = await request
        .head(path(ROOM_205))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher());

      await archiveRealm(db, new URL(EDUCATION));
      let before = gateStats().policyLoads;
      let own = await request
        .head(path(ROOM_204))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(own.status, 200, 'the discovery answer');
      assert.notOk(own.get('etag'), 'with no card headers');
      assert.notOk(
        own.get('X-Boxel-Realm-Archived'),
        'and nothing saying the realm is archived',
      );
      assert.deepEqual(
        headersOf(own),
        headersOf(denied),
        'the same answer the gate’s refusal gets while the realm is active',
      );
      assert.strictEqual(
        gateStats().policyLoads,
        before,
        'and the read never reaches the gate',
      );

      let reader = await request
        .head(path(ROOM_204))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.reader());
      assert.strictEqual(reader.status, 403, 'a reader meets the seal');
      assert.strictEqual(reader.get('X-Boxel-Realm-Archived'), 'true');
    });
  });

  module('the status-code table', function () {
    const ROOM_999 = `${EDUCATION}classrooms/room-999`;
    const NOWHERE = { module: `${EDUCATION}nowhere`, name: 'Nowhere' };

    function createOf(type: { module: string; name: string }) {
      return invoke('create', {
        data: { type: 'card', attributes: {}, meta: { adoptsFrom: type } },
      });
    }

    function getSource(url: string, auth?: string) {
      let req = request
        .get(path(url))
        .set('Accept', SupportedMimeType.CardSource);
      return auth ? req.set('Authorization', auth) : req;
    }

    // Counts the definitions the realm looks up while `run` runs.
    async function definitionLookupsDuring(run: () => Promise<unknown>) {
      let lookup = education.operationCore.definitionLookup;
      let original = lookup.lookupDefinition;
      let count = 0;
      lookup.lookupDefinition = (...args) => {
        count++;
        return original.apply(lookup, args);
      };
      try {
        await run();
      } finally {
        lookup.lookupDefinition = original;
      }
      return count;
    }

    test('the whole table, on both transports', async function (assert) {
      // Each situation as each transport can reach it. A card+json refusal
      // reports its status alone, so a code is asserted only on the envelope.
      // A caller who may read the realm reaches the gate only by writing,
      // which the card+json read does not do.
      let rows: {
        situation: string;
        caller: 'anonymous' | 'reader' | 'teacher';
        card?: () => Test;
        envelope?: () => Test;
        status: number;
        code: string;
      }[] = [
        {
          situation: 'no credentials, a card',
          caller: 'anonymous',
          card: () => getCard(ROOM_204),
          envelope: () =>
            operations(
              EDUCATION,
              undefined,
              invoke('read', { href: ROOM_204 }),
            ),
          status: 401,
          code: 'actor-required',
        },
        {
          situation: 'no credentials, nothing there',
          caller: 'anonymous',
          card: () => getCard(ROOM_999),
          envelope: () =>
            operations(
              EDUCATION,
              undefined,
              invoke('read', { href: ROOM_999 }),
            ),
          status: 401,
          code: 'actor-required',
        },
        {
          situation: 'realm read, no grant',
          caller: 'reader',
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.reader(),
              invoke('archive', { href: ROOM_205 }),
            ),
          status: 403,
          code: 'operation-not-permitted',
        },
        {
          situation: 'realm read, nothing there',
          caller: 'reader',
          card: () => getCard(ROOM_999, AUTH.reader()),
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.reader(),
              invoke('delete', { href: ROOM_999 }),
            ),
          status: 404,
          code: 'target-not-found',
        },
        {
          situation: 'no realm read, no grant',
          caller: 'teacher',
          card: () => getCard(NOTE, AUTH.teacher()),
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.teacher(),
              invoke('read', { href: NOTE }),
            ),
          status: 404,
          code: 'target-not-found',
        },
        {
          situation: 'no realm read, a predicate that is false',
          caller: 'teacher',
          card: () => getCard(ROOM_205, AUTH.teacher()),
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.teacher(),
              invoke('read', { href: ROOM_205 }),
            ),
          status: 404,
          code: 'target-not-found',
        },
        {
          situation: 'no realm read, nothing there',
          caller: 'teacher',
          card: () => getCard(ROOM_999, AUTH.teacher()),
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.teacher(),
              invoke('read', { href: ROOM_999 }),
            ),
          status: 404,
          code: 'target-not-found',
        },
        {
          situation: 'no realm read, a predicate that throws',
          caller: 'teacher',
          card: () => getCard(`${EDUCATION}syllabi/algebra`, AUTH.teacher()),
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.teacher(),
              invoke('read', { href: `${EDUCATION}syllabi/algebra` }),
            ),
          status: 404,
          code: 'target-not-found',
        },
        {
          situation: 'module source, no realm read',
          caller: 'teacher',
          card: () => getSource(`${EDUCATION}classroom.gts`, AUTH.teacher()),
          status: 404,
          code: 'target-not-found',
        },
        {
          situation: 'an operation the target’s def kind does not carry',
          caller: 'reader',
          envelope: () =>
            operations(
              EDUCATION,
              AUTH.reader(),
              invoke('transform', { href: `${EDUCATION}classroom.gts` }),
            ),
          status: 405,
          code: 'operation-not-allowed',
        },
      ];
      let observed: { caller: string; status: number }[] = [];
      for (let row of rows) {
        if (row.card) {
          let response = await row.card();
          observed.push({ caller: row.caller, status: response.status });
          assert.strictEqual(
            response.status,
            row.status,
            `${row.situation}: card+json status`,
          );
        }
        if (row.envelope) {
          let response = await row.envelope();
          observed.push({ caller: row.caller, status: response.status });
          assert.strictEqual(
            response.status,
            row.status,
            `${row.situation}: envelope status`,
          );
          assert.strictEqual(
            errorOf(response).code,
            row.code,
            `${row.situation}: envelope code`,
          );
        }
      }
      let callersAnswered = (status: number) => [
        ...new Set(
          observed
            .filter((answer) => answer.status === status)
            .map((answer) => answer.caller),
        ),
      ];
      assert.deepEqual(
        callersAnswered(401),
        ['anonymous'],
        'a 401 only ever answered a request with no credentials',
      );
      assert.deepEqual(
        callersAnswered(403),
        ['reader'],
        'and a 403 only ever a caller who may read the realm',
      );
      await pointAt(`${ORG}policies/nowhere`);
      for (let [transport, response] of [
        ['card+json', await getCard(ROOM_204, AUTH.teacher())],
        [
          'envelope',
          await operations(
            EDUCATION,
            AUTH.teacher(),
            invoke('read', { href: ROOM_204 }),
          ),
        ],
      ] as const) {
        assert.strictEqual(
          response.status,
          500,
          `a policy the realm cannot load: ${transport} status`,
        );
      }
    });

    test('a card no grant admits is, to a caller who may not read the realm, the same answer as a card that is not there', async function (assert) {
      let deniedRead = await getCard(ROOM_205, AUTH.teacher());
      let deniedBatch = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('read', { href: ROOM_205 }),
      );
      let unknownType = await operations(
        EDUCATION,
        AUTH.teacher(),
        createOf(NOWHERE),
      );
      assert.strictEqual(
        (
          await operations(
            EDUCATION,
            AUTH.admin(),
            invoke('delete', { href: ROOM_205 }),
          )
        ).status,
        200,
        'the admin deletes the classroom',
      );
      let goneRead = await getCard(ROOM_205, AUTH.teacher());
      let goneBatch = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('read', { href: ROOM_205 }),
      );
      assert.strictEqual(deniedRead.status, 404, 'card+json: refused');
      assert.strictEqual(goneRead.status, 404, 'card+json: gone');
      assert.strictEqual(
        goneRead.text,
        deniedRead.text,
        'card+json: the two bodies are the same, byte for byte',
      );
      assert.strictEqual(deniedBatch.status, 404, 'envelope: refused');
      assert.strictEqual(goneBatch.status, 404, 'envelope: gone');
      assert.strictEqual(
        goneBatch.text,
        deniedBatch.text,
        'envelope: the two bodies are the same, byte for byte',
      );
      assert.strictEqual(
        unknownType.text,
        deniedBatch.text,
        'and a create of a type the realm has no definition for says no more',
      );
    });

    test('a write resting on a predicate says no more than a missing target to a caller who may not read the realm', async function (assert) {
      // The teacher's grant on deleting a classroom rests on a predicate, so
      // for room-205 the gate matches a grant and leaves the predicate to
      // run. Room-998 and room-999 do not exist.
      let query = (...entries: unknown[]) =>
        request
          .post(`${path(EDUCATION)}_operations`)
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', SupportedMimeType.BoxelOperations)
          .set('Content-Type', SupportedMimeType.BoxelOperations)
          .set('Authorization', AUTH.teacher())
          .send(envelope(...entries));
      let before = gateStats().predicateEvaluations;
      let existing = await query(invoke('delete', { href: ROOM_205 }));
      let missing = await query(invoke('delete', { href: ROOM_999 }));
      // A QUERY can't write, so the batch refuses a write the policy grants
      // outright with the same answer, and never runs the delete's predicate.
      // Nor can it send a request outside the realm, which needs the realm's
      // write permission too, so a granted one is answered alike and sent
      // nowhere.
      let granted = await query(
        invoke('rename', { href: ROOM_204, data: { title: 'Room 204B' } }),
      );
      let calling = await query(invoke('notifyParents', { href: ROOM_204 }));
      assert.strictEqual(existing.status, 404, 'QUERY: a card that exists');
      assert.strictEqual(
        existing.text,
        missing.text,
        'QUERY: the same answer as one that does not',
      );
      assert.strictEqual(
        granted.text,
        missing.text,
        'QUERY: and as a write the policy grants',
      );
      assert.strictEqual(
        calling.text,
        missing.text,
        'QUERY: and as a request outside the realm the policy grants',
      );
      assert.strictEqual(
        gateStats().predicateEvaluations,
        before,
        'QUERY: no predicate was evaluated for any of them',
      );
      assert.strictEqual(
        await titleOf(ROOM_204),
        'Room 204',
        'QUERY: renamed nothing',
      );
      let first = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('delete', { href: ROOM_205 }),
        invoke('read', { href: ROOM_999 }),
      );
      let second = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('delete', { href: `${EDUCATION}classrooms/room-998` }),
        invoke('read', { href: ROOM_999 }),
      );
      assert.strictEqual(
        first.status,
        404,
        'POST: a batch after a card that exists',
      );
      assert.strictEqual(
        first.text,
        second.text,
        'POST: the same answer, at the same entry, as after one that does not',
      );
      assert.strictEqual(
        await titleOf(ROOM_205),
        'Room 205',
        'and nothing was deleted',
      );
    });

    test('a target described by a query says nothing about what the query matches to a caller who may not read the realm', async function (assert) {
      let described = (title: string) =>
        operations(
          EDUCATION,
          AUTH.teacher(),
          invoke('read', {
            'boxel:target': {
              query: { 'item.on': CLASSROOM, eq: { 'item.title': title } },
              expect: 'one',
            },
          }),
        );
      let matching = await described('Room 204');
      let matchingNothing = await described('Room 999');
      assert.strictEqual(matching.status, 400);
      assert.strictEqual(
        matching.text,
        matchingNothing.text,
        'a query that matches a card and one that matches none get the same answer',
      );
    });

    test('a caller who may read the realm is told exactly what went wrong', async function (assert) {
      let denied = await operations(
        EDUCATION,
        AUTH.reader(),
        invoke('archive', { href: ROOM_205 }),
      );
      assert.strictEqual(denied.status, 403);
      assert.true(
        errorOf(denied).detail.includes(ROOM_205),
        'the refusal names the card the caller named',
      );
      let unknownType = await operations(
        EDUCATION,
        AUTH.reader(),
        createOf(NOWHERE),
      );
      assert.strictEqual(unknownType.status, 404);
      assert.true(
        errorOf(unknownType).detail.startsWith('no definition for'),
        `a create of an unknown type says why: ${errorOf(unknownType).detail}`,
      );
      let missing = await operations(
        EDUCATION,
        AUTH.reader(),
        invoke('read', { href: ROOM_999 }),
      );
      assert.strictEqual(missing.status, 404);
      assert.true(
        errorOf(missing).detail.includes(ROOM_999),
        `a read of a missing card says which: ${errorOf(missing).detail}`,
      );
    });

    test('a request that authenticated nobody is told to authenticate before anything about its path is resolved', async function (assert) {
      let answers: Response[] = [];
      let lookups = await definitionLookupsDuring(async () => {
        for (let url of [ROOM_204, ROOM_999]) {
          answers.push(await getCard(url));
          answers.push(
            await operations(
              EDUCATION,
              undefined,
              invoke('read', { href: url }),
            ),
          );
        }
      });
      let [card, batch, missingCard, missingBatch] = answers;
      for (let response of answers) {
        assert.strictEqual(response.status, 401);
        assert.strictEqual(errorOf(response).code, 'actor-required');
      }
      assert.strictEqual(
        missingCard.text,
        card.text,
        'card+json: a path that names nothing gets the same answer',
      );
      assert.strictEqual(
        missingBatch.text,
        batch.text,
        'envelope: a target that is not there gets the same answer',
      );
      assert.strictEqual(lookups, 0, 'no definition was looked up');
      assert.strictEqual(gateStats().policyLoads, 0, 'nor the policy loaded');
      assert.true(
        (await definitionLookupsDuring(() =>
          getCard(ROOM_204, AUTH.teacher()),
        )) > 0,
        'where a signed-in caller’s read of the same card looks one up',
      );
    });

    test('a HEAD of stored bytes says nothing to a caller who may not read the realm', async function (assert) {
      let head = (url: string, accept: string, auth: string) =>
        request
          .head(path(url))
          .set('Accept', accept)
          .set('Authorization', auth);
      let headersOf = (response: Response) =>
        Object.entries(response.headers as Record<string, string>)
          .filter(([name]) => name !== 'date')
          .sort(([a], [b]) => a.localeCompare(b));
      const EXISTING = `${EDUCATION}classrooms/room-205.json`;
      const MISSING = `${EDUCATION}classrooms/room-999.json`;
      // `image/png` is an Accept no route claims, so its `HEAD` reaches the
      // fallback file serve rather than a discovery route.
      for (let accept of [SupportedMimeType.CardSource, 'image/png']) {
        let existing = await head(EXISTING, accept, AUTH.teacher());
        let missing = await head(MISSING, accept, AUTH.teacher());
        assert.strictEqual(
          existing.status,
          missing.status,
          `${accept}: a file that exists and one that does not share a status`,
        );
        assert.notOk(existing.get('etag'), `${accept}: and carry no validator`);
        assert.deepEqual(
          headersOf(existing),
          headersOf(missing),
          `${accept}: or any header that tells them apart`,
        );
      }
      let reader = await head(
        EXISTING,
        SupportedMimeType.CardSource,
        AUTH.reader(),
      );
      let refused = await head(
        EXISTING,
        SupportedMimeType.CardSource,
        AUTH.teacher(),
      );
      assert.notDeepEqual(
        headersOf(reader),
        headersOf(refused),
        'where a reader gets the file’s own headers',
      );
    });

    test('a target outside the realm is refused before the policy is loaded', async function (assert) {
      await assert.rejects(
        resolveGatedOperation(
          education.operationCore,
          { kind: 'instance', url: `${ORG}note` },
          'read',
          newOperationScope(education.operationCore, {
            caller: scopeCallerFor(TEACHER),
            coarseDeclined: 'all',
          }),
        ),
        /operation-not-permitted/,
        'the refusal every declined invocation gets',
      );
      assert.strictEqual(
        gateStats().policyLoads,
        0,
        'and no policy was loaded',
      );
    });

    test('module source and the file tree are not there for a caller who may not read the realm', async function (assert) {
      let source = await getSource(`${EDUCATION}classroom.gts`, AUTH.teacher());
      let missingSource = await getSource(
        `${EDUCATION}nowhere.gts`,
        AUTH.teacher(),
      );
      assert.strictEqual(source.status, 404, 'module source');
      assert.strictEqual(
        source.text.replaceAll('classroom.gts', 'nowhere.gts'),
        missingSource.text,
        'the same answer as for a module that does not exist',
      );
      let module = await request
        .get(path(`${EDUCATION}classroom`))
        .set('Accept', '*/*')
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(module.status, 404, 'the transpiled module serve');
      let listing = await request
        .get(path(`${EDUCATION}classrooms/`))
        .set('Accept', SupportedMimeType.DirectoryListing)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(listing.status, 404, 'a directory listing');

      assert.strictEqual(
        (await getSource(`${EDUCATION}classroom.gts`, AUTH.reader())).status,
        200,
        'a reader reads the module source',
      );
      assert.strictEqual(
        (
          await request
            .get(path(`${EDUCATION}classrooms/`))
            .set('Accept', SupportedMimeType.DirectoryListing)
            .set('Authorization', AUTH.reader())
        ).status,
        200,
        'and lists the directory',
      );
      // Module source is read through the gate like any file, so a caller who
      // presents no credentials is asked to sign in the way the gate asks.
      let anonymous = await getSource(`${EDUCATION}classroom.gts`);
      assert.strictEqual(
        anonymous.status,
        401,
        'and nobody is asked to sign in',
      );
      assert.strictEqual(
        JSON.parse(anonymous.text).errors?.[0]?.code,
        'actor-required',
      );
    });
  });

  module('a target a query finds', function () {
    // The policy above with one rule more: a `query` grant on every
    // classroom, so a caller who may not read the realm can find classrooms
    // by query. Each one found is then gated on the entry's own operation,
    // which for a delete admits only a classroom the caller teaches.
    async function enumerable() {
      await org.write(
        'policies/enumerable.json',
        policyCard([
          ...RULES,
          { targetType: CLASSROOM, grants: [{ operation: 'query' }] },
        ]),
      );
      await org.indexing();
      await pointAt(`${ORG}policies/enumerable`);
    }

    const EVERY_CLASSROOM = { query: { 'item.on': CLASSROOM }, expect: 'many' };

    test('each card a query finds is gated, and one refused refuses the batch without naming it', async function (assert) {
      await enumerable();
      let response = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('delete', { 'boxel:target': EVERY_CLASSROOM }),
      );
      assertNotThere(
        assert,
        response,
        'a delete of every classroom, two of which the teacher does not teach',
      );
      let [error] = (
        JSON.parse(response.text) as {
          errors: { id?: string; meta?: { entry?: string } }[];
        }
      ).errors;
      assert.strictEqual(error.id, undefined, 'the refusal carries no id');
      assert.true(
        /^\[0\]\.boxel:target\[[0-3]\]$/.test(error.meta?.entry ?? ''),
        `it names the found entry by position alone: ${error.meta?.entry}`,
      );
      for (let room of [ROOM_204, ROOM_205, ROOM_206, HOMEROOM]) {
        assert.strictEqual(
          (await getCard(room, AUTH.admin())).status,
          200,
          `${room} was not deleted`,
        );
      }
    });

    test('an entry both grants admit runs against every card the query finds', async function (assert) {
      await enumerable();
      let response = await operations(
        EDUCATION,
        AUTH.teacher(),
        invoke('rename', {
          'boxel:target': EVERY_CLASSROOM,
          data: { title: 'Renamed' },
        }),
      );
      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      for (let room of [ROOM_204, ROOM_205, ROOM_206, HOMEROOM]) {
        assert.strictEqual(await titleOf(room), 'Renamed', `${room} renamed`);
      }
    });
  });

  module('what does not change', function () {
    test('a realm with no policy answers every refusal as the realm ACL gave it', async function (assert) {
      await pointAt(null);
      let read = await getCard(ROOM_204, AUTH.teacher());
      assert.strictEqual(read.status, 403);
      assert.strictEqual(read.text, INSUFFICIENT);
      let batch = await operations(
        EDUCATION,
        AUTH.reader(),
        invoke('delete', { href: BULLETIN_1 }),
      );
      assert.strictEqual(batch.status, 403);
      assert.strictEqual(batch.text, INSUFFICIENT);
      let orgRead = await request
        .get(path(`${ORG}note`))
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', `Bearer ${createJWT(org, TEACHER, [])}`);
      assert.strictEqual(orgRead.status, 403);
      assert.strictEqual(orgRead.text, INSUFFICIENT);
      let source = await request
        .get(path(`${EDUCATION}classroom.gts`))
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(source.status, 403, 'module source');
      assert.strictEqual(source.text, INSUFFICIENT);
      let anonymous = await getCard(ROOM_204);
      assert.strictEqual(anonymous.status, 401);
      assert.strictEqual(anonymous.text, MISSING_AUTH);
      assert.deepEqual(gateStats(), {
        policyLoads: 0,
        predicateEvaluations: 0,
        pendingDischarges: 0,
        definitionLookups: 0,
        snapshotReads: 0,
        ancestorDefinitionReads: 0,
        lockedTypeReads: 0,
      });
    });

    test('a realm with no policy answers a verbatim write as the realm ACL refused it', async function (assert) {
      await pointAt(null);
      let source = await request
        .post(`${path(BULLETIN_1)}.json`)
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', AUTH.reader())
        .send(card(adoptsFrom(BULLETIN), { body: 'Patched' }));
      assert.strictEqual(source.status, 403, 'a card+source write');
      assert.strictEqual(source.text, INSUFFICIENT);
      let atomic = await request
        .post(`${path(EDUCATION)}_atomic`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', AUTH.reader())
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'update',
                href: './bulletins/b1.json',
                data: {
                  type: 'card',
                  attributes: { body: 'Patched' },
                  meta: { adoptsFrom: adoptsFrom(BULLETIN) },
                },
              },
            ],
          }),
        );
      assert.strictEqual(atomic.status, 403, 'an /_atomic write');
      assert.strictEqual(atomic.text, INSUFFICIENT);
      assert.strictEqual(gateStats().policyLoads, 0);
    });
  });
});

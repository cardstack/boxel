import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { Test, SuperTest, Response } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  internalKeyFor,
  ri,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmAdapter,
} from '@cardstack/runtime-common';
import type { LocalPath } from '@cardstack/runtime-common/paths';
import {
  automationRef,
  readAutomationDeclaration,
} from '@cardstack/runtime-common/automation-declaration';
import {
  pauseAutomation,
  switchOnAutomation,
  type AutomationActorOptions,
} from '@cardstack/runtime-common/automations';
import {
  setLintAdmissionSink,
  setPolicyDecisionSink,
  type LintAdmissionEvent,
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
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { warmLintThread } from './helpers/lint-thread.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';
import { insertBoxelApiAccessToken } from './server-endpoints/helpers.ts';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import { resolveOAuthAccessToken } from '../lib/oauth-provider/lookup.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  oauthIssuer,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';

// The verbatim writes — the card+source write, its octet-stream spelling, the
// card+source removal and `/_atomic` — reach the policy gate for a caller the
// realm ACL declined, each write as the operation it amounts to on its path:
// a card's document as the card's `create`, `update` or `delete`, and any
// other file as the file's `update`. So such a caller writes through them
// exactly what the operations envelope admits them to write, and is refused
// what it refuses.
//
// The Education realm's policy card lives in an Org realm nobody the Education
// realm serves can read. A teacher holds no permission on the Education realm,
// and a reader may read it but not write it.
const EDUCATION = 'http://127.0.0.1:4444/education/';
const ORG = 'http://127.0.0.1:4444/org/';
const POLICY_CARD = `${ORG}policies/education`;
const ADMIN = '@education-admin:localhost';
const ORG_ADMIN = '@org-admin:localhost';
const READER = '@reader:localhost';
const TEACHER = '@teacher:localhost';
const COLLEAGUE = '@colleague:localhost';
// Reads both realms, so may ask the Org realm's policy card about the
// Education realm's files.
const POLICY_AUTHOR = '@policy-author:localhost';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};
const GTS_FILE_DEF = {
  module: rri('@cardstack/base/gts-file-def'),
  name: 'GtsFileDef',
};
const MARKDOWN_DEF = {
  module: rri('@cardstack/base/markdown-file-def'),
  name: 'MarkdownDef',
};
const JSON_FILE_DEF = {
  module: rri('@cardstack/base/json-file-def'),
  name: 'JsonFileDef',
};
const FILE_DEF = { module: rri('@cardstack/base/card-api'), name: 'FileDef' };
const TS_FILE_DEF = {
  module: rri('@cardstack/base/ts-file-def'),
  name: 'TsFileDef',
};
const TEXT_FILE_DEF = {
  module: rri('@cardstack/base/text-file-def'),
  name: 'TextFileDef',
};

const CLASSROOM = { module: `${EDUCATION}classroom`, name: 'Classroom' };
const BULLETIN = { module: `${EDUCATION}bulletin`, name: 'Bulletin' };
const NOTICE = { module: `${EDUCATION}notice`, name: 'Notice' };

const TEACHES = '.teacherIds | any(. == actor())';

const CLASSROOM_MODULE = `
  import { contains, containsMany, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Classroom extends CardDef {
    @field title = contains(StringField);
    @field teacherIds = containsMany(StringField);
  }
`;

const BULLETIN_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Bulletin extends CardDef {
    @field body = contains(StringField);
  }
`;

const NOTICE_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Notice extends CardDef {
    @field body = contains(StringField);
  }
`;

type Grant = { operation: string; where?: unknown; paths?: string[] };
type Rule = { targetType: { module: string; name: string }; grants: Grant[] };

// Classroom writes rest on a predicate, which the write lock decides. Bulletin
// and Notice writes are granted outright, so a replacement that turns one into
// the other is matched on a type each grant covers. A module's source is
// granted its update outright, and a text file's update rests on a predicate,
// which no file write is admitted on.
const EDUCATION_RULES: Rule[] = [
  {
    targetType: CLASSROOM,
    grants: [
      { operation: 'create', where: TEACHES },
      { operation: 'update', where: TEACHES },
      { operation: 'delete', where: TEACHES },
    ],
  },
  {
    targetType: BULLETIN,
    grants: [
      { operation: 'create' },
      { operation: 'update' },
      { operation: 'delete' },
    ],
  },
  {
    targetType: NOTICE,
    grants: [
      { operation: 'create' },
      { operation: 'update' },
      { operation: 'delete' },
    ],
  },
  { targetType: GTS_FILE_DEF, grants: [{ operation: 'update' }] },
  { targetType: MARKDOWN_DEF, grants: [{ operation: 'update' }] },
  { targetType: JSON_FILE_DEF, grants: [{ operation: 'update' }] },
  {
    targetType: TEXT_FILE_DEF,
    grants: [{ operation: 'update', where: TEACHES }],
  },
];

// Every data file's update, which reaches a file whose extension names no
// file def of its own, such as a stylesheet, and a script's. A rule on
// `FileDef` never reaches module source, so the script is granted by its own
// rule.
const FILE_RULES: Rule[] = [
  { targetType: FILE_DEF, grants: [{ operation: 'update' }] },
  { targetType: TS_FILE_DEF, grants: [{ operation: 'update' }] },
];

// A data file's update under `assets/` alone, which covers no file stored in
// the Education realm.
const ASSET_RULES: Rule[] = [
  {
    targetType: FILE_DEF,
    grants: [{ operation: 'update', paths: ['assets/'] }],
  },
];

// Module source's update through `TsFileDef` alone, which reaches a `.gts`
// module because `GtsFileDef` descends from it.
const SCRIPT_RULES: Rule[] = [
  { targetType: TS_FILE_DEF, grants: [{ operation: 'update' }] },
];

// A bulletin's read alone, which lets a caller write nothing.
const READ_RULES: Rule[] = [
  { targetType: BULLETIN, grants: [{ operation: 'read' }] },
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
  type: { module: string; name: string },
  attributes: Record<string, unknown>,
) {
  return JSON.stringify(
    { data: { type: 'card', attributes, meta: { adoptsFrom: type } } },
    null,
    2,
  );
}

const relative = {
  classroom: { module: '../classroom', name: 'Classroom' },
  bulletin: { module: '../bulletin', name: 'Bulletin' },
  notice: { module: '../notice', name: 'Notice' },
};

function classroom(title: string, teacherIds: string[]) {
  return card(relative.classroom, { title, teacherIds });
}

const SCRIPT = "await realm.fs.writeText('imported.txt', 'done');\n";
const AUTOMATION = `${EDUCATION}automations/nightly`;

function automationCard({
  script = '../scripts/nightly.js',
  expression = '30 2 * * *',
}: { script?: string; expression?: string } = {}) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name: 'Nightly import' },
        triggers: [
          {
            kind: 'cron',
            label: 'nightly',
            expression,
            timeZone: 'America/Chicago',
            untilDate: null,
            untilTime: null,
            count: null,
            date: null,
            time: null,
            webhookPath: null,
          },
        ],
        operations: [],
        caps: {
          callApiCalls: 0,
          responseBytes: 0,
          resolveCalls: 0,
          aiCredits: 0,
          writes: 5,
          seconds: 300,
          dailyCredits: 50,
          monthlyCredits: 500,
        },
        params: [],
        batchedAI: false,
        batchDeadlineMinutes: null,
      },
      relationships: {
        script: { links: { self: script } },
      },
      meta: { adoptsFrom: automationRef },
    },
  });
}

module(basename(import.meta.filename), function (hooks) {
  let education: Realm;
  // Writes to the education realm's files without indexing them: the file
  // watcher is off in this suite.
  let educationFiles: RealmAdapter;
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
            'notice.gts': NOTICE_MODULE,
            'notes.txt': 'Bring a coat',
            'notes.md': '# Notes',
            'styles.css': 'body { color: black; }',
            'data/schedule.json': JSON.stringify({ day: 'Friday' }),
            'minutes.txt': 'Approved',
            'scripts/nightly.js': SCRIPT,
            'automations/nightly.json': automationCard(),
            'classrooms/room-204.json': classroom('Room 204', [TEACHER]),
            'classrooms/room-205.json': classroom('Room 205', [COLLEAGUE]),
            'bulletins/b1.json': card(relative.bulletin, {
              body: 'Picture day is Friday',
            }),
            'bulletins/b2.json': card(relative.bulletin, {
              body: 'The library opens at eight',
            }),
            'bulletins/term-2026.1.json': card(relative.bulletin, {
              body: 'Picture day, second notice',
            }),
          },
          permissions: {
            [ADMIN]: ['read', 'write', 'realm-owner'],
            [READER]: ['read'],
            [POLICY_AUTHOR]: ['read'],
          },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/education.json': policyCard(EDUCATION_RULES),
            'policies/files.json': policyCard(FILE_RULES),
            'policies/assets.json': policyCard(ASSET_RULES),
            'policies/readers.json': policyCard(READ_RULES),
            'policies/scripts.json': policyCard(SCRIPT_RULES),
          },
          permissions: {
            [ORG_ADMIN]: ['read', 'write', 'realm-owner'],
            [POLICY_AUTHOR]: ['read'],
          },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
    });
    db = dbAdapter;
    server = result.testRealmHttpServer;
    request = supertest(server);
    let educationIndex = result.realms.findIndex(
      (realm) => realm.url === EDUCATION,
    );
    education = result.realms[educationIndex];
    educationFiles = result.realmAdapters[educationIndex];
    org = result.realms.find((realm) => realm.url === ORG)!;
  }

  async function stop() {
    education.__testOnlySetBeforeBatchLock(undefined);
    for (let realm of [education, org]) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(server);
    resetCatalogRealms();
  }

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

  const AUTH = {
    admin: () =>
      `Bearer ${createJWT(education, ADMIN, ['read', 'write', 'realm-owner'])}`,
    reader: () => `Bearer ${createJWT(education, READER, ['read'])}`,
    teacher: () => `Bearer ${createJWT(education, TEACHER, [])}`,
  };

  function path(localPath: string) {
    return `${new URL(EDUCATION).pathname}${localPath}`;
  }

  async function stored(localPath: string) {
    return await education.operationCore.readFileAsText(localPath as LocalPath);
  }

  async function storedAttributes(localPath: string) {
    let text = await stored(localPath);
    return text === undefined
      ? undefined
      : (JSON.parse(text) as { data: { attributes: Record<string, unknown> } })
          .data.attributes;
  }

  function writeSource(localPath: string, auth: string, text: string) {
    return request
      .post(path(localPath))
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', auth)
      .send(text);
  }

  function writeBytes(localPath: string, auth: string, text: string) {
    return request
      .post(path(localPath))
      .set('Accept', SupportedMimeType.OctetStream)
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', auth)
      .send(Buffer.from(text));
  }

  function removeSource(localPath: string, auth: string) {
    return request
      .delete(path(localPath))
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', auth);
  }

  type AtomicEntry = {
    op: 'add' | 'update';
    href: string;
    text?: string;
    card?: string;
  };

  // Each entry writes a card's document as a card resource, or any text as a
  // source resource, the way the Realm Runner saves a card's source.
  function atomic(auth: string, ...entries: AtomicEntry[]) {
    return request
      .post(path('_atomic'))
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Authorization', auth)
      .send(
        JSON.stringify({
          'atomic:operations': entries.map(({ op, href, text, card }) => ({
            op,
            href,
            data:
              card !== undefined
                ? (JSON.parse(card) as { data: unknown }).data
                : { type: 'source', attributes: { content: text }, meta: {} },
          })),
        }),
      );
  }

  function operations(auth: string, ...entries: unknown[]) {
    return request
      .post(path('_operations'))
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set('Authorization', auth)
      .send(JSON.stringify({ 'boxel:operations': entries }));
  }

  function classroomUpdate(href: string, title: string) {
    return {
      op: 'invoke',
      'boxel:name': 'update',
      href,
      data: {
        type: 'card',
        attributes: { title },
        meta: {
          adoptsFrom: { module: rri(CLASSROOM.module), name: 'Classroom' },
        },
      },
    };
  }

  // Runs `change` after the gate has judged a request's writes and before
  // the request takes its write lock.
  function betweenGateAndLock(change: () => Promise<unknown>) {
    education.__testOnlySetBeforeBatchLock(async () => {
      education.__testOnlySetBeforeBatchLock(undefined);
      await change();
    });
  }

  // Points the Education realm at the policy card `card` names in the Org
  // realm.
  async function pointAt(card: string) {
    await education.write(
      'realm.json',
      realmConfigCardJSON({ name: 'Education', policy: `${ORG}${card}` }),
    );
    await education.indexing();
  }

  type Question = {
    actor: string;
    target: string;
    operation: string;
    unstored?: { type: { module: string; name: string }; path: string };
  };

  // Asks the policy card the Education realm names, as a policy author, what
  // it decides for the question.
  async function ask(question: Question) {
    let card = (
      JSON.parse((await stored('realm.json'))!) as {
        data: { attributes: { policy?: string } };
      }
    ).data.attributes.policy!;
    return await request
      .post(`${new URL(ORG).pathname}_operations`)
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set('Authorization', `Bearer ${createJWT(org, POLICY_AUTHOR, ['read'])}`)
      .send(
        JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'explain',
              href: card,
              data: question,
            },
          ],
        }),
      );
  }

  async function explain(question: Question) {
    let response = await ask(question);
    if (response.status !== 200) {
      throw new Error(
        `explain(${JSON.stringify(question)}) answered ${status(response)}`,
      );
    }
    return (
      response.body as {
        'atomic:results': {
          decision: string;
          reason: string;
          target: string;
        }[];
      }
    )['atomic:results'][0];
  }

  // What the capability check answers the caller for each target's
  // operation, in the order asked.
  async function capabilities(
    auth: string,
    checks: { target: string; operation: string }[],
  ) {
    let response = await request
      .post(`${new URL(EDUCATION).pathname}_capabilities`)
      .set('Accept', SupportedMimeType.JSON)
      .set('Content-Type', SupportedMimeType.JSON)
      .set('Authorization', auth)
      .send({ checks });
    if (response.status !== 200) {
      throw new Error(`capability check answered ${status(response)}`);
    }
    return (
      response.body as {
        checks: { allowed: boolean; reason?: string }[];
      }
    ).checks.map(({ allowed, reason }) =>
      reason === undefined ? { allowed } : { allowed, reason },
    );
  }

  function status(response: Response) {
    return `${response.status} ${response.text.slice(0, 300)}`;
  }

  module('/_atomic', function () {
    test('a batch every write of which a grant admits lands whole', async function (assert) {
      let response = await atomic(
        AUTH.teacher(),
        {
          op: 'update',
          href: './classrooms/room-204.json',
          text: classroom('Room 204, renamed', [TEACHER]),
        },
        {
          op: 'update',
          href: './bulletins/b1.json',
          card: card(relative.bulletin, { body: 'Picture day moved' }),
        },
      );
      assert.strictEqual(response.status, 201, status(response));
      assert.strictEqual(
        (await storedAttributes('classrooms/room-204.json'))?.title,
        'Room 204, renamed',
        'the classroom the teacher teaches, which a predicate admits, is written',
      );
      assert.strictEqual(
        (await storedAttributes('bulletins/b1.json'))?.body,
        'Picture day moved',
        'and so is the bulletin a grant admits outright',
      );
    });

    test('a batch with one write no grant admits is refused whole, and nothing lands', async function (assert) {
      let response = await atomic(
        AUTH.teacher(),
        {
          op: 'update',
          href: './bulletins/b1.json',
          text: card(relative.bulletin, { body: 'Picture day moved' }),
        },
        {
          op: 'update',
          href: './classrooms/room-205.json',
          text: classroom('Room 205, renamed', [COLLEAGUE]),
        },
      );
      assert.strictEqual(
        response.status,
        404,
        `a caller who may not read the realm is told the refused card is not there: ${status(response)}`,
      );
      assert.strictEqual(
        (await storedAttributes('bulletins/b1.json'))?.body,
        'Picture day is Friday',
        'the write the grant admits did not land either',
      );
      assert.strictEqual(
        (await storedAttributes('classrooms/room-205.json'))?.title,
        'Room 205',
      );

      let reader = await atomic(AUTH.reader(), {
        op: 'update',
        href: './classrooms/room-205.json',
        text: classroom('Room 205, renamed', [COLLEAGUE]),
      });
      assert.strictEqual(
        reader.status,
        403,
        `a reader is told the write is not permitted: ${status(reader)}`,
      );
    });

    test('a write the predicate admits at the gate is judged again under the lock', async function (assert) {
      let response = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './classrooms/room-204.json',
        text: classroom('Room 204, handed over', [COLLEAGUE]),
      });
      assert.strictEqual(
        response.status,
        201,
        `the predicate reads the card the write changes, which the teacher teaches: ${status(response)}`,
      );
      let again = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './classrooms/room-204.json',
        text: classroom('Room 204, taken back', [TEACHER]),
      });
      assert.strictEqual(
        again.status,
        404,
        `once the card names another teacher, the predicate refuses: ${status(again)}`,
      );
      assert.strictEqual(
        (await storedAttributes('classrooms/room-204.json'))?.title,
        'Room 204, handed over',
      );
    });

    test('a reader creates a card a grant admits at the path the write names; a caller who may not read the realm does not', async function (assert) {
      let created = await atomic(AUTH.reader(), {
        op: 'add',
        href: './bulletins/b3.json',
        card: card(relative.bulletin, { body: 'Bake sale' }),
      });
      assert.strictEqual(created.status, 201, status(created));
      assert.strictEqual(
        (await storedAttributes('bulletins/b3.json'))?.body,
        'Bake sale',
      );
      let teacher = await atomic(AUTH.teacher(), {
        op: 'add',
        href: './bulletins/b4.json',
        card: card(relative.bulletin, { body: 'Book fair' }),
      });
      assert.strictEqual(
        teacher.status,
        404,
        `the realm mints the ids of what such a caller creates, and this write names its own: ${status(teacher)}`,
      );
      assert.strictEqual(await stored('bulletins/b4.json'), undefined);
    });

    test('the write the envelope admits and refuses is the write /_atomic admits and refuses', async function (assert) {
      let enveloped = await operations(
        AUTH.teacher(),
        classroomUpdate(`${EDUCATION}classrooms/room-204`, 'Envelope'),
      );
      let atomicWrite = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './classrooms/room-204.json',
        text: classroom('Atomic', [TEACHER]),
      });
      assert.deepEqual(
        [enveloped.status, atomicWrite.status],
        [200, 201],
        `both admit the classroom the teacher teaches: ${status(enveloped)} / ${status(atomicWrite)}`,
      );
      let refusedEnvelope = await operations(
        AUTH.teacher(),
        classroomUpdate(`${EDUCATION}classrooms/room-205`, 'Envelope'),
      );
      let refusedAtomic = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './classrooms/room-205.json',
        text: classroom('Atomic', [COLLEAGUE]),
      });
      assert.deepEqual(
        [refusedEnvelope.status, refusedAtomic.status],
        [404, 404],
        'and both refuse the one the teacher does not',
      );
    });
  });

  module('a replacement that changes a card’s type', function () {
    test('is refused on every verbatim route, though a grant covers each type', async function (assert) {
      let notice = card(relative.notice, { body: 'Picture day is Friday' });
      let responses = [
        await writeSource('bulletins/b1.json', AUTH.reader(), notice),
        await writeBytes('bulletins/b1.json', AUTH.reader(), notice),
        await atomic(AUTH.reader(), {
          op: 'update',
          href: './bulletins/b1.json',
          text: notice,
        }),
        await atomic(AUTH.reader(), {
          op: 'update',
          href: './bulletins/b1.json',
          card: notice,
        }),
      ];
      assert.deepEqual(
        responses.map((response) => response.status),
        [403, 403, 403, 403],
        responses.map(status).join(' / '),
      );
      let notACard = await writeSource(
        'bulletins/b1.json',
        AUTH.reader(),
        JSON.stringify({ body: 'Picture day is Friday' }),
      );
      assert.strictEqual(
        notACard.status,
        403,
        `and so is one that leaves bytes that are not a card: ${status(notACard)}`,
      );
      assert.deepEqual(
        JSON.parse((await stored('bulletins/b1.json'))!).data.meta.adoptsFrom,
        relative.bulletin,
        'the card keeps its type',
      );

      let sameType = await writeSource(
        'bulletins/b1.json',
        AUTH.reader(),
        card(
          { module: rri(BULLETIN.module), name: 'Bulletin' },
          { body: 'Picture day moved' },
        ),
      );
      assert.strictEqual(
        sameType.status,
        204,
        `a type named another way is the same type: ${status(sameType)}`,
      );
    });
  });

  module('card+source', function () {
    test('a write and a removal are judged as the card’s update and delete', async function (assert) {
      let written = await writeSource(
        'classrooms/room-204.json',
        AUTH.teacher(),
        classroom('Room 204, renamed', [TEACHER]),
      );
      assert.strictEqual(written.status, 204, status(written));
      assert.strictEqual(
        (await storedAttributes('classrooms/room-204.json'))?.title,
        'Room 204, renamed',
      );
      let refused = await writeSource(
        'classrooms/room-205.json',
        AUTH.teacher(),
        classroom('Room 205, renamed', [COLLEAGUE]),
      );
      let missing = await writeSource(
        'classrooms/room-999.json',
        AUTH.teacher(),
        classroom('Room 999', [COLLEAGUE]),
      );
      assert.strictEqual(refused.status, 404, status(refused));
      assert.strictEqual(
        refused.text.replaceAll('room-205', 'room-999'),
        missing.text,
        'a card no grant admits is told as a card that is not there, byte for byte',
      );

      let removed = await removeSource('bulletins/b2.json', AUTH.teacher());
      assert.strictEqual(removed.status, 204, status(removed));
      assert.strictEqual(await stored('bulletins/b2.json'), undefined);
      let notRemoved = await removeSource(
        'classrooms/room-205.json',
        AUTH.teacher(),
      );
      let missingRemoval = await removeSource(
        'classrooms/room-999.json',
        AUTH.teacher(),
      );
      assert.strictEqual(notRemoved.status, 404, status(notRemoved));
      assert.strictEqual(
        notRemoved.text.replaceAll('room-205', 'room-999'),
        missingRemoval.text,
        'and so is a removal, byte for byte',
      );
      assert.ok(
        await stored('classrooms/room-205.json'),
        'the classroom no grant admits is still there',
      );

      let refusedBytes = await writeBytes(
        'classrooms/room-205.json',
        AUTH.teacher(),
        classroom('Room 205, renamed', [COLLEAGUE]),
      );
      let missingBytes = await writeBytes(
        'classrooms/room-999.json',
        AUTH.teacher(),
        classroom('Room 999', [COLLEAGUE]),
      );
      assert.strictEqual(
        refusedBytes.text.replaceAll('room-205', 'room-999'),
        missingBytes.text,
        'and so is the octet-stream write, byte for byte',
      );
    });

    test('a module’s source is written on a grant on its type, and only an existing module', async function (assert) {
      let changed = BULLETIN_MODULE.replace('body', 'text');
      let written = await writeSource('bulletin.gts', AUTH.teacher(), changed);
      assert.strictEqual(written.status, 204, status(written));
      assert.strictEqual(await stored('bulletin.gts'), changed);

      let created = await writeSource(
        'flyer.gts',
        AUTH.teacher(),
        BULLETIN_MODULE,
      );
      assert.strictEqual(
        created.status,
        404,
        `a file def carries no create, so no grant creates a module: ${status(created)}`,
      );
      assert.strictEqual(await stored('flyer.gts'), undefined);
      let removed = await removeSource('notice.gts', AUTH.teacher());
      assert.strictEqual(
        removed.status,
        404,
        `nor a delete, so no grant removes one: ${status(removed)}`,
      );
      assert.ok(await stored('notice.gts'));

      let viaAtomic = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './notice.gts',
        text: NOTICE_MODULE.replace('body', 'text'),
      });
      assert.strictEqual(viaAtomic.status, 201, status(viaAtomic));
    });

    test('a data file’s update is admitted only by a grant with no predicate', async function (assert) {
      let written = await writeBytes(
        'notes.txt',
        AUTH.teacher(),
        'Bring a hat',
      );
      assert.strictEqual(
        written.status,
        404,
        `the only grant on a text file rests on a predicate: ${status(written)}`,
      );
      assert.strictEqual(await stored('notes.txt'), 'Bring a coat');
      let admin = await writeBytes('notes.txt', AUTH.admin(), 'Bring a hat');
      assert.strictEqual(
        admin.status,
        204,
        'a caller the ACL allows is not judged',
      );
    });
  });
  // Lint is what a caller runs on a module before saving it, so a caller the
  // ACL refuses lints only where the policy lets them update a module.
  module('/_lint', function (hooks) {
    warmLintThread(hooks);

    // What the realm logs of each admission the policy decides, without the
    // time it took.
    let admissions: Omit<LintAdmissionEvent, 'totalMs'>[];
    hooks.beforeEach(function () {
      admissions = [];
      setLintAdmissionSink(({ totalMs: _t, ...event }) =>
        admissions.push(event),
      );
    });
    hooks.afterEach(function () {
      setLintAdmissionSink(undefined);
    });

    function admission(admitted: boolean) {
      return {
        kind: 'lint-admission',
        realmURL: EDUCATION,
        actor: TEACHER,
        admitted,
        policyUnreadable: false,
      };
    }

    const UNUSED_IMPORT = `import { CardDef, FieldDef } from '@cardstack/base/card-api';

export class Flyer extends CardDef {}
`;

    function lint(auth: string | undefined) {
      let call = request
        .post(path('_lint'))
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', SupportedMimeType.JSON)
        .set('X-Filename', 'flyer.gts');
      return (auth ? call.set('Authorization', auth) : call).send(
        UNUSED_IMPORT,
      );
    }

    test('a caller the policy lets update a module lints one, and gets the autofixed text', async function (assert) {
      let response = await lint(AUTH.teacher());
      assert.strictEqual(response.status, 200, status(response));
      assert.strictEqual(
        (response.body as { output: string }).output,
        `import { CardDef } from '@cardstack/base/card-api';

export class Flyer extends CardDef {}
`,
      );
      let admin = await lint(AUTH.admin());
      assert.deepEqual(
        response.body,
        admin.body,
        'the answer a caller the ACL allows gets',
      );
      assert.deepEqual(
        admissions,
        [admission(true)],
        'the policy’s admission is logged, and a caller the ACL allows never reaches it',
      );
    });

    test('a grant on TsFileDef alone admits a lint of a .gts module', async function (assert) {
      await pointAt('policies/scripts');
      let response = await lint(AUTH.teacher());
      assert.strictEqual(response.status, 200, status(response));
      assert.deepEqual(admissions, [admission(true)]);
    });

    test('the connector lints for a caller the policy lets update a module, as the route does', async function (assert) {
      let origin = new URL(EDUCATION).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let { token } = await insertBoxelApiAccessToken(
        db,
        TEACHER,
        'boxel:read boxel:write',
        { origin },
      );
      let lookup = await resolveOAuthAccessToken(
        db,
        token,
        oauthIssuer(origin),
      );
      if (!lookup.ok) {
        throw new Error('the token did not resolve');
      }
      let access = inProcessRealmAccess(
        inProcessHostFor(db, origin, async () => education),
      );
      let connector = await access.lint(
        { realm: EDUCATION, filename: 'flyer.gts', source: UNUSED_IMPORT },
        {
          scopes: lookup.caller.scopes,
          oauthCaller: lookup.caller,
          requester: requesterFromOAuthCaller(lookup.caller, mcp),
          callId: 'test-call',
        },
      );
      let route = await lint(AUTH.teacher());
      assert.strictEqual(route.status, 200, status(route));
      assert.deepEqual(connector, route.body, 'the report the route answers');
    });

    test('a caller the policy lets only read is refused, as the realm ACL refuses them', async function (assert) {
      await pointAt('policies/readers');
      let response = await lint(AUTH.teacher());
      assert.strictEqual(response.status, 403, status(response));
      let anonymous = await lint(undefined);
      assert.strictEqual(
        anonymous.status,
        401,
        `a caller who isn't signed in is told to authenticate: ${status(anonymous)}`,
      );
      let reader = await lint(AUTH.reader());
      assert.strictEqual(
        reader.status,
        200,
        `a caller the ACL lets read lints: ${status(reader)}`,
      );
      assert.deepEqual(
        admissions,
        [admission(false)],
        'the refusal is logged, and neither a caller who isn’t signed in nor one the ACL allows reaches the policy',
      );
    });

    test('a grant on FileDef reaches no module, so it admits no lint', async function (assert) {
      await pointAt('policies/assets');
      let response = await lint(AUTH.teacher());
      assert.strictEqual(response.status, 403, status(response));
      let paths = await request
        .post(`${new URL(EDUCATION).pathname}_capabilities`)
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .set('Authorization', AUTH.reader())
        .send({
          grantedPaths: [
            { type: GTS_FILE_DEF, operation: 'update' },
            { type: FILE_DEF, operation: 'update' },
          ],
        });
      assert.strictEqual(paths.status, 200, status(paths));
      assert.deepEqual(
        (paths.body as { grantedPaths: { paths: unknown }[] }).grantedPaths.map(
          (answer) => answer.paths,
        ),
        ['none', ['assets/']],
        'the paths the policy grants a module’s update are the ones a write is admitted under',
      );
    });
  });

  // A caller the policy judges is served the report on a write of their own,
  // keeping only what is on paths their policy lets them read, and is refused
  // every other report as the realm ACL refuses them.
  module('/_indexing-errors', function (hooks) {
    const MEMO = { module: `${EDUCATION}memo`, name: 'Memo' };
    const MEMO_MODULE = `
      import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      export class Memo extends CardDef {
        @field body = contains(StringField);
        // Searchable, so indexing loads it and records a broken target.
        @field related = linksTo(() => Memo, { searchable: true });
      }
    `;
    // A board of a type no grant reaches, which uses the memo module.
    const BOARD_MODULE = `
      import { field, linksTo, CardDef } from "@cardstack/base/card-api";
      import { Memo } from "./memo";
      export class MemoBoard extends CardDef {
        @field memo = linksTo(() => Memo);
      }
    `;
    // A memo module whose class no longer exists: every card that uses it
    // fails to index.
    const BROKEN_MEMO_MODULE = `
      import { CardDef } from "@cardstack/base/card-api";
      export class SomethingElse extends CardDef {}
    `;
    const TALLY = { module: `${EDUCATION}tally`, name: 'Tally' };
    // A tally labelled "boom" fails to index: its computed field throws.
    const TALLY_MODULE = `
      import { contains, field, CardDef } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      export class Tally extends CardDef {
        @field label = contains(StringField);
        @field shout = contains(StringField, {
          // @js-compute-fixture: throws on purpose, where a formula gives null
          computeVia: function (this: Tally) {
            if (this.label === 'boom') {
              throw new Error('a tally cannot shout boom');
            }
            return this.label;
          },
        });
      }
    `;
    // Memos are written and read, and the memo module's source is written
    // and read. Tallies are written and read, but their stored documents are
    // not. Nothing else is.
    const CHECK_RULES: Rule[] = [
      {
        targetType: MEMO,
        grants: [
          { operation: 'create' },
          { operation: 'update' },
          { operation: 'read' },
          { operation: 'readSource' },
        ],
      },
      {
        targetType: GTS_FILE_DEF,
        grants: [
          { operation: 'update', paths: ['memo.gts'] },
          { operation: 'readSource', paths: ['memo.gts'] },
        ],
      },
      {
        targetType: TALLY,
        grants: [
          { operation: 'create' },
          { operation: 'update' },
          { operation: 'read' },
        ],
      },
    ];
    // The same, but a memo or a tally is read only where a condition on it
    // holds.
    const CONDITIONAL_READ_RULES: Rule[] = CHECK_RULES.map((rule) => ({
      ...rule,
      grants: rule.grants.map((grant) =>
        grant.operation !== 'read'
          ? grant
          : {
              ...grant,
              where:
                rule.targetType === MEMO
                  ? '.body == "Hello"'
                  : '.label == "boom"',
            },
      ),
    }));

    hooks.beforeEach(async function () {
      await org.write('policies/checks.json', policyCard(CHECK_RULES));
      await org.indexing();
      await education.write('memo.gts', MEMO_MODULE);
      await education.write('memo-board.gts', BOARD_MODULE);
      await education.write('tally.gts', TALLY_MODULE);
      await education.write(
        'memos/m0.json',
        card({ module: '../memo', name: 'Memo' }, { body: 'Hello' }),
      );
      await education.write(
        'boards/board1.json',
        JSON.stringify({
          data: {
            type: 'card',
            relationships: { memo: { links: { self: '../memos/m0' } } },
            meta: {
              adoptsFrom: { module: '../memo-board', name: 'MemoBoard' },
            },
          },
        }),
      );
      await education.indexing();
      await pointAt('policies/checks');
    });

    function write(localPath: string, auth: string, text: string, id: string) {
      return writeSource(localPath, auth, text).set(
        'X-Boxel-Client-Request-Id',
        id,
      );
    }

    // A tally the teacher creates, and then saves labelled "boom", so the
    // save (`teacher-tally`) leaves it failing to index. The realm refuses a
    // create whose card does not index, so the card is created clean first.
    // A type declared as the tally is declared, with any `relationships`,
    // fails the same way.
    async function brokenTally(
      assert: Assert,
      type: { module: string; name: string } = TALLY,
      relationships?: Record<string, unknown>,
    ): Promise<string> {
      let tally = (label: string) =>
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { label },
            ...(relationships ? { relationships } : {}),
            meta: { adoptsFrom: type },
          },
        });
      let created = await request
        .post(new URL(EDUCATION).pathname)
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', AUTH.teacher())
        .send(tally('fine'));
      assert.strictEqual(created.status, 201, status(created));
      let id = (created.body as { data: { id: string } }).data.id;
      let saved = await write(
        `${new URL(id).pathname.slice(new URL(EDUCATION).pathname.length)}.json`,
        AUTH.teacher(),
        tally('boom'),
        'teacher-tally',
      );
      assert.strictEqual(saved.status, 204, status(saved));
      return id;
    }

    // The report on one write, on a list of writes (`touchedBy` repeated),
    // or on the whole realm.
    function report(auth: string | undefined, touchedBy?: string | string[]) {
      let ids = touchedBy === undefined ? [] : [touchedBy].flat();
      let call = request
        .get(
          `${path('_indexing-errors')}${ids
            .map(
              (id, index) =>
                `${index === 0 ? '?' : '&'}touchedBy=${encodeURIComponent(id)}`,
            )
            .join('')}`,
        )
        .set('Accept', SupportedMimeType.JSONAPI);
      return auth ? call.set('Authorization', auth) : call;
    }

    type Report = {
      data: { type: string; attributes: { url: string } }[];
      meta: {
        transientRenderRetriesExhausted: number;
        write: {
          outcome: string;
          indexedURLs?: string[];
          withheld?: number;
        };
        writes?: Report['meta']['write'][];
      };
    };

    test('a policy-only writer checks its own card write, as a reader of the realm sees it', async function (assert) {
      let memo = JSON.stringify({
        data: {
          type: 'card',
          attributes: { body: 'Points nowhere' },
          relationships: { related: { links: { self: './missing' } } },
          meta: { adoptsFrom: { module: '../memo', name: 'Memo' } },
        },
      });
      // A verbatim write is judged as the card's update, so it rewrites a
      // memo that is there.
      let written = await write(
        'memos/m0.json',
        AUTH.teacher(),
        memo,
        'teacher-card',
      );
      assert.strictEqual(written.status, 204, status(written));
      let response = await report(AUTH.teacher(), 'teacher-card');
      assert.strictEqual(response.status, 200, status(response));
      let body = response.body as Report;
      assert.strictEqual(body.meta.write.outcome, 'errors');
      assert.deepEqual(
        [
          ...new Set(
            body.data.map(
              ({ type, attributes }) => `${type} ${attributes.url}`,
            ),
          ),
        ],
        [`broken-link ${EDUCATION}memos/m0.json`],
        'the broken link the write left is reported',
      );
      let reader = await report(AUTH.reader(), 'teacher-card');
      assert.deepEqual(
        body,
        reader.body,
        'nothing is withheld: the writer may read every path it reports on',
      );
    });

    test('a policy-only writer checks its own module write, and the cards it broke are withheld and counted', async function (assert) {
      let written = await write(
        'memo.gts',
        AUTH.teacher(),
        BROKEN_MEMO_MODULE,
        'teacher-module',
      );
      assert.strictEqual(written.status, 204, status(written));
      let reader = await report(AUTH.reader(), 'teacher-module');
      assert.strictEqual(reader.status, 200, status(reader));
      let whole = reader.body as Report;
      let found = whole.data.map(({ attributes }) => attributes.url);
      assert.ok(
        found.includes(`${EDUCATION}memos/m0.json`),
        `the memo fails with the module it uses: ${JSON.stringify(found)}`,
      );
      assert.ok(
        found.some((url) => url.startsWith(`${EDUCATION}boards/`)),
        `and so does the board: ${JSON.stringify(found)}`,
      );

      let response = await report(AUTH.teacher(), 'teacher-module');
      assert.strictEqual(response.status, 200, status(response));
      let body = response.body as Report;
      assert.strictEqual(
        body.meta.write.outcome,
        'errors',
        'the write still reads as having errors',
      );
      // The memo's class is gone, and the policy's rule on it went with it, so
      // no grant reaches the memo, though it was theirs to read before.
      assert.deepEqual(body.data, [], 'no finding is on a path they may read');
      assert.strictEqual(body.meta.write.withheld, whole.data.length);
      assert.deepEqual(
        body.meta.write.indexedURLs,
        whole.meta.write.indexedURLs!.filter(
          (url) => url === `${EDUCATION}memo.gts`,
        ),
        'only the module they may read is named',
      );
      let listed = await report(AUTH.teacher(), [
        'teacher-module',
        'teacher-module',
      ]);
      assert.strictEqual(listed.status, 200, status(listed));
      assert.deepEqual(
        listed.body.data,
        [],
        'the list form shows no finding off their paths either',
      );
      assert.deepEqual(
        listed.body.meta.writes,
        [{ ...body.meta.write, touchedBy: 'teacher-module' }],
        'and counts what it withholds for each write',
      );
    });

    test('a policy-only writer sees the error on a card it saved that failed to index, though it may not read the card’s source', async function (assert) {
      let id = await brokenTally(assert);

      let response = await report(AUTH.teacher(), 'teacher-tally');
      assert.strictEqual(response.status, 200, status(response));
      let body = response.body as Report;
      assert.strictEqual(body.meta.write.outcome, 'errors');
      assert.deepEqual(
        body.data.map(({ type, attributes }) => `${type} ${attributes.url}`),
        [`indexing-error ${id}.json`],
        'the error on the card they saved is reported',
      );
      assert.strictEqual(body.meta.write.withheld, undefined);
      assert.deepEqual(body.meta.write.indexedURLs, [`${id}.json`]);

      let source = await request
        .get(`${new URL(id).pathname}.json`)
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', AUTH.teacher());
      assert.strictEqual(
        source.status,
        404,
        `the card's stored document stays closed to them: ${status(source)}`,
      );
    });

    test('a conditional read is judged against a broken card’s stored document, and admits no card whose type no longer loads', async function (assert) {
      await org.write(
        'policies/conditional.json',
        policyCard(CONDITIONAL_READ_RULES),
      );
      await org.indexing();
      await pointAt('policies/conditional');

      let id = await brokenTally(assert);
      let tally = (await report(AUTH.teacher(), 'teacher-tally'))
        .body as Report;
      assert.deepEqual(
        tally.data.map(({ type, attributes }) => `${type} ${attributes.url}`),
        [`indexing-error ${id}.json`],
        'the tally’s type still loads, so the condition holds on its stored document',
      );

      let written = await write(
        'memo.gts',
        AUTH.teacher(),
        BROKEN_MEMO_MODULE,
        'teacher-module',
      );
      assert.strictEqual(written.status, 204, status(written));
      let memo = (await report(AUTH.teacher(), 'teacher-module'))
        .body as Report;
      assert.notOk(
        memo.data.some(
          ({ attributes }) => attributes.url === `${EDUCATION}memos/m0.json`,
        ),
        'the memo’s type no longer loads, so nothing can judge the condition on it',
      );
      assert.ok(
        (memo.meta.write.withheld ?? 0) > 0,
        'and it is counted as withheld',
      );
    });

    const PINNED = { module: `${EDUCATION}pinned`, name: 'Pinned' };
    const PLAN_LINK = { plan: { links: { self: `${EDUCATION}plans/p1` } } };
    type Finding = {
      url: string;
      withheldErrors?: number;
      errorDoc: {
        message: string;
        deps?: string[];
        additionalErrors: unknown[] | null;
      };
    };

    // A plan whose private module throws when it loads, and a pinned card,
    // declared as the tally is, that links to it. The teacher may create,
    // update and read pinned cards, and nothing else.
    async function pinnedAndPlan() {
      await education.write(
        'private-plan.gts',
        `
        import { CardDef } from "@cardstack/base/card-api";
        throw new Error('the private plan is a secret');
        export class Plan extends CardDef {}
      `,
      );
      await education.write(
        'plans/p1.json',
        card({ module: '../private-plan', name: 'Plan' }, {}),
      );
      await education.write(
        'pinned.gts',
        TALLY_MODULE.replace(
          'export class Tally extends CardDef {',
          `export class Pinned extends CardDef {
      // Searchable, so indexing loads the plan, and records its error.
      @field plan = linksTo(CardDef, { searchable: true });`,
        )
          .replace(
            'contains, field, CardDef',
            'contains, field, linksTo, CardDef',
          )
          .replace('this: Tally', 'this: Pinned'),
      );
      await education.indexing();
      await org.write(
        'policies/pinned.json',
        policyCard([
          {
            targetType: PINNED,
            grants: [
              { operation: 'create' },
              { operation: 'update' },
              { operation: 'read' },
            ],
          },
        ]),
      );
      await org.indexing();
      await pointAt('policies/pinned');
      // The plan module's error rides along on another error only once the
      // definition cache holds it.
      await education.operationCore.definitionLookup
        .lookupDefinition({
          module: rri(`${EDUCATION}private-plan`),
          name: 'Plan',
        })
        .catch(() => undefined);
    }

    test('a broken card’s error shows them nothing of a module its links reach that they may not read', async function (assert) {
      await pinnedAndPlan();
      let id = await brokenTally(assert, PINNED, PLAN_LINK);
      let reader = await report(AUTH.reader(), 'teacher-tally');
      assert.strictEqual(reader.status, 200, status(reader));
      let shown = (reader.body as Report).data[0].attributes as Finding;
      assert.ok(
        shown.errorDoc.deps?.includes(`${EDUCATION}private-plan`),
        `a reader of the realm is shown the plan module among its dependencies: ${JSON.stringify(shown.errorDoc.deps)}`,
      );

      let response = await report(AUTH.teacher(), 'teacher-tally');
      assert.strictEqual(response.status, 200, status(response));
      let body = response.body as Report;
      assert.deepEqual(
        body.data.map(({ type, attributes }) => `${type} ${attributes.url}`),
        [`indexing-error ${id}.json`],
        'the error on the card they saved is reported',
      );
      let text = JSON.stringify(body);
      let named = /private-plan|plans\/p1/.test(text);
      assert.false(named, `nothing names the plan or its module: ${text}`);
      assert.notOk(
        text.includes('the private plan is a secret'),
        `nor shows the module's error: ${text}`,
      );
      let finding = body.data[0].attributes as Finding;
      assert.strictEqual(
        finding.errorDoc.additionalErrors,
        null,
        'no other error rides along',
      );
      let shownErrors = shown.errorDoc.additionalErrors?.length ?? 0;
      assert.ok(
        shownErrors > 0,
        'a reader of the realm is shown the plan module’s error among the others',
      );
      assert.strictEqual(
        finding.withheldErrors,
        shownErrors,
        'and the teacher is told how many are left out',
      );
      assert.strictEqual(
        finding.errorDoc.message,
        'a tally cannot shout boom',
        'the card’s own error is kept',
      );
    });

    test('a broken card whose type declares its read non-grantable stays withheld, though a grant reads the type', async function (assert) {
      const SEALED = {
        module: `${EDUCATION}sealed-tally`,
        name: 'SealedTally',
      };
      await education.write(
        'sealed-tally.gts',
        TALLY_MODULE.replace(
          'export class Tally extends CardDef {',
          `export class SealedTally extends CardDef {
        @operation static read = { base: 'read', nonGrantable: true };`,
        )
          .replace(
            'import StringField from "@cardstack/base/string";',
            `import StringField from "@cardstack/base/string";
      import { operation } from "@cardstack/base/operations";`,
          )
          .replace('this: Tally', 'this: SealedTally'),
      );
      await education.indexing();
      await org.write(
        'policies/sealed.json',
        policyCard([
          {
            targetType: SEALED,
            grants: [
              { operation: 'create' },
              { operation: 'update' },
              { operation: 'read' },
            ],
          },
        ]),
      );
      await org.indexing();
      await pointAt('policies/sealed');

      await brokenTally(assert, SEALED);
      let response = await report(AUTH.teacher(), 'teacher-tally');
      assert.strictEqual(response.status, 200, status(response));
      let body = response.body as Report;
      assert.strictEqual(body.meta.write.outcome, 'errors');
      assert.deepEqual(body.data, [], 'the card’s error is not reported');
      assert.strictEqual(
        body.meta.write.withheld,
        1,
        'and is counted as withheld',
      );
    });

    test('a card whose class its writer’s module write removed stays withheld, though a grant reads the type it descends from', async function (assert) {
      const NOTE = { module: `${EDUCATION}note`, name: 'Note' };
      await education.write(
        'note.gts',
        `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class Note extends CardDef {
            @field body = contains(StringField);
          }
        `,
      );
      await education.write(
        'jotting.gts',
        `
          import { Note } from "./note";
          export class Jotting extends Note {}
        `,
      );
      await education.write(
        'jottings/j0.json',
        card({ module: '../jotting', name: 'Jotting' }, { body: 'Hello' }),
      );
      await education.indexing();
      // Notes are read, and the jotting module's source is written. The
      // removed class can't be read for a `nonGrantable` read, so the grant on
      // Note can't admit the jotting.
      await org.write(
        'policies/notes.json',
        policyCard([
          { targetType: NOTE, grants: [{ operation: 'read' }] },
          {
            targetType: GTS_FILE_DEF,
            grants: [{ operation: 'update', paths: ['jotting.gts'] }],
          },
        ]),
      );
      await org.indexing();
      await pointAt('policies/notes');

      let written = await write(
        'jotting.gts',
        AUTH.teacher(),
        BROKEN_MEMO_MODULE,
        'teacher-jotting',
      );
      assert.strictEqual(written.status, 204, status(written));
      let response = await report(AUTH.teacher(), 'teacher-jotting');
      assert.strictEqual(response.status, 200, status(response));
      let body = response.body as Report;
      assert.strictEqual(body.meta.write.outcome, 'errors');
      assert.deepEqual(body.data, [], 'nothing it broke is reported');
      assert.ok(
        (body.meta.write.withheld ?? 0) > 0,
        'the jotting’s error is counted as withheld',
      );
    });

    test('the report on another user’s write, or on the whole realm, is refused as the realm ACL refuses', async function (assert) {
      let written = await write(
        'memos/m2.json',
        AUTH.admin(),
        card({ module: '../memo', name: 'Memo' }, { body: 'From the admin' }),
        'admin-card',
      );
      assert.strictEqual(written.status, 204, status(written));
      let others = await report(AUTH.teacher(), 'admin-card');
      assert.strictEqual(others.status, 403, status(others));
      let whole = await report(AUTH.teacher());
      assert.strictEqual(whole.status, 403, status(whole));
      assert.deepEqual(
        others.body,
        whole.body,
        'the refusal the whole realm’s report gets',
      );
      let own = await write(
        'memos/m0.json',
        AUTH.teacher(),
        card({ module: '../memo', name: 'Memo' }, { body: 'Their own' }),
        'teacher-own',
      );
      assert.strictEqual(own.status, 204, status(own));
      let mixed = await report(AUTH.teacher(), ['teacher-own', 'admin-card']);
      assert.strictEqual(
        mixed.status,
        403,
        `a list naming another’s write is refused whole: ${status(mixed)}`,
      );
      assert.deepEqual(mixed.body, whole.body);
      let reused = await write(
        'memos/m0.json',
        AUTH.teacher(),
        card({ module: '../memo', name: 'Memo' }, { body: 'Same id' }),
        'admin-card',
      );
      assert.strictEqual(reused.status, 204, status(reused));
      let shared = await report(AUTH.teacher(), 'admin-card');
      assert.strictEqual(
        shared.status,
        403,
        `a write id the writer shares with another’s write is not theirs: ${status(shared)}`,
      );
      for (let touchedBy of [undefined, 'admin-card']) {
        let anonymous = await report(undefined, touchedBy);
        assert.strictEqual(
          anonymous.status,
          401,
          `a caller who isn’t signed in is told to authenticate: ${status(anonymous)}`,
        );
      }
      let reader = await report(AUTH.reader());
      assert.strictEqual(
        reader.status,
        200,
        `a reader is served the whole realm’s report: ${status(reader)}`,
      );
    });
  });

  module('the write lock', function () {
    test('a predicate the gate admitted is judged again against the card the lock finds', async function (assert) {
      betweenGateAndLock(() =>
        education.write(
          'classrooms/room-204.json',
          classroom('Room 204', [COLLEAGUE]),
        ),
      );
      let response = await writeSource(
        'classrooms/room-204.json',
        AUTH.teacher(),
        classroom('Room 204, renamed', [TEACHER]),
      );
      assert.strictEqual(
        response.status,
        404,
        `the card another writer handed over is refused: ${status(response)}`,
      );
      assert.deepEqual(
        await storedAttributes('classrooms/room-204.json'),
        { title: 'Room 204', teacherIds: [COLLEAGUE] },
        'and the other writer’s card stands',
      );
    });

    test('a write the gate judged as one type is refused once the card is another', async function (assert) {
      betweenGateAndLock(() =>
        education.write(
          'bulletins/b1.json',
          card(relative.notice, { body: 'Now a notice' }),
        ),
      );
      let response = await atomic(AUTH.reader(), {
        op: 'update',
        href: './bulletins/b1.json',
        text: card(relative.bulletin, { body: 'Picture day moved' }),
      });
      assert.strictEqual(response.status, 403, status(response));
      assert.deepEqual(
        JSON.parse((await stored('bulletins/b1.json'))!).data.meta.adoptsFrom,
        relative.notice,
        'the card keeps the type the other writer gave it',
      );
    });
  });

  module('a data file', function () {
    test('a grant on its type updates it through every route, as through the envelope', async function (assert) {
      let source = await writeSource('notes.md', AUTH.teacher(), '# Source');
      assert.strictEqual(source.status, 204, status(source));
      assert.strictEqual(await stored('notes.md'), '# Source');
      let bytes = await writeBytes('notes.md', AUTH.teacher(), '# Bytes');
      assert.strictEqual(bytes.status, 204, status(bytes));
      assert.strictEqual(await stored('notes.md'), '# Bytes');
      let viaAtomic = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './notes.md',
        text: '# Atomic',
      });
      assert.strictEqual(viaAtomic.status, 201, status(viaAtomic));
      assert.strictEqual(await stored('notes.md'), '# Atomic');
      let enveloped = await operations(AUTH.teacher(), {
        op: 'invoke',
        'boxel:name': 'update',
        href: `${EDUCATION}notes.md`,
        data: { content: '# Envelope' },
      });
      assert.strictEqual(enveloped.status, 200, status(enveloped));
      assert.strictEqual(await stored('notes.md'), '# Envelope');
    });

    test('a grant on its type never turns it into a card, on any route', async function (assert) {
      let before = await stored('data/schedule.json');
      let policyCardDocument = policyCard([]);
      let enveloped = await operations(AUTH.reader(), {
        op: 'invoke',
        'boxel:name': 'update',
        href: `${EDUCATION}data/schedule.json`,
        data: { content: policyCardDocument },
      });
      assert.notStrictEqual(
        enveloped.status,
        200,
        `the envelope refuses it: ${status(enveloped)}`,
      );
      let withMalformedIncluded = await operations(AUTH.reader(), {
        op: 'invoke',
        'boxel:name': 'update',
        href: `${EDUCATION}data/schedule.json`,
        data: {
          content: JSON.stringify({
            ...JSON.parse(policyCardDocument),
            included: [{ id: 'x', type: 'junk' }],
          }),
        },
      });
      assert.notStrictEqual(
        withMalformedIncluded.status,
        200,
        `as it does a card document whose included is malformed: ${status(
          withMalformedIncluded,
        )}`,
      );
      let source = await writeSource(
        'data/schedule.json',
        AUTH.reader(),
        policyCardDocument,
      );
      assert.strictEqual(
        source.status,
        403,
        `and so does a card+source write: ${status(source)}`,
      );
      let viaAtomic = await atomic(AUTH.reader(), {
        op: 'update',
        href: './data/schedule.json',
        text: policyCardDocument,
      });
      assert.strictEqual(
        viaAtomic.status,
        403,
        `and /_atomic: ${status(viaAtomic)}`,
      );
      assert.strictEqual(
        await stored('data/schedule.json'),
        before,
        'the data file is untouched',
      );
      let data = await writeSource(
        'data/schedule.json',
        AUTH.reader(),
        JSON.stringify({ day: 'Monday' }),
      );
      assert.strictEqual(
        data.status,
        204,
        `while a write of data is its update: ${status(data)}`,
      );
    });

    test('a file whose extension names no file def of its own is judged as the file it is', async function (assert) {
      await pointAt('policies/files');
      let response = await writeSource(
        'styles.css',
        AUTH.teacher(),
        'body { color: blue; }',
      );
      assert.strictEqual(
        response.status,
        204,
        `a grant on FileDef updates a stylesheet: ${status(response)}`,
      );
      assert.strictEqual(await stored('styles.css'), 'body { color: blue; }');
      for (let [actor, auth, color] of [
        ['a caller who may not read the realm', AUTH.teacher(), 'green'],
        ['a reader', AUTH.reader(), 'red'],
      ] as const) {
        let enveloped = await operations(auth, {
          op: 'invoke',
          'boxel:name': 'update',
          href: `${EDUCATION}styles.css`,
          data: { content: `body { color: ${color}; }` },
        });
        assert.strictEqual(
          enveloped.status,
          200,
          `the envelope updates it for ${actor}: ${status(enveloped)}`,
        );
        assert.strictEqual(
          await stored('styles.css'),
          `body { color: ${color}; }`,
        );
      }

      // A script is admitted as the file it is too, and the envelope still
      // won't replace a module's source.
      let script = await operations(AUTH.teacher(), {
        op: 'invoke',
        'boxel:name': 'update',
        href: `${EDUCATION}scripts/nightly.js`,
        data: { content: '// grantee\n' },
      });
      assert.strictEqual(
        script.status,
        405,
        `the envelope refuses a script as a module: ${status(script)}`,
      );
    });

    test('the envelope reads nothing stored at a file no grant covers, and a missing script is not found', async function (assert) {
      await pointAt('policies/assets');
      let update = (auth: string, href: string) =>
        operations(auth, {
          op: 'invoke',
          'boxel:name': 'update',
          href,
          data: { content: 'b {}' },
        });
      // Resolving an envelope update reads the target's index row whatever
      // the path holds. An update no grant covers at the path reads nothing
      // more: the stored bytes are never opened, so a stored file and a path
      // that holds nothing each cost that one read.
      let reads = async (href: string) => {
        let before = education.__testOnlyPolicyTargetReads();
        let response = await update(AUTH.teacher(), href);
        return {
          response,
          reads: education.__testOnlyPolicyTargetReads() - before,
        };
      };
      let uncovered = await reads(`${EDUCATION}styles.css`);
      let missing = await reads(`${EDUCATION}missing.css`);
      assert.notStrictEqual(
        uncovered.response.status,
        200,
        status(uncovered.response),
      );
      assert.strictEqual(
        uncovered.response.status,
        missing.response.status,
        `a caller who may not read the realm is refused as a path that holds nothing is: ${status(uncovered.response)} / ${status(missing.response)}`,
      );
      assert.deepEqual(
        [uncovered.reads, missing.reads],
        [1, 1],
        'what the path holds was never read',
      );
      assert.strictEqual(await stored('styles.css'), 'body { color: black; }');

      await pointAt('policies/files');
      let script = await update(
        AUTH.reader(),
        `${EDUCATION}scripts/missing.js`,
      );
      assert.strictEqual(
        script.status,
        404,
        `a script that isn't stored is not found: ${status(script)}`,
      );
    });
  });

  // A run acts as its automation's payer, a direct writer, so a grant never
  // changes the script a switched-on automation runs (ADR 028 §1.2).
  module('a switched-on automation’s script', function () {
    function options(): AutomationActorOptions {
      return {
        matrixServerName: 'localhost',
        virtualNetwork: createVirtualNetwork(),
      };
    }

    async function switchOn() {
      let virtualNetwork = createVirtualNetwork();
      let entry = await education.realmIndexQueryEngine.instance(
        new URL(AUTOMATION),
      );
      if (entry?.type !== 'instance') {
        throw new Error(`the automation card is not indexed: ${entry?.type}`);
      }
      let read = readAutomationDeclaration(
        {
          url: AUTOMATION,
          realmURL: entry.realmURL,
          types: entry.types,
          instance: entry.instance,
        },
        {
          automationTypeKey: internalKeyFor(
            automationRef,
            undefined,
            virtualNetwork,
          ),
          virtualNetwork,
        },
      );
      if (!read.ok) {
        throw new Error(
          `the automation card doesn't read: ${JSON.stringify(read.problems)}`,
        );
      }
      let result = await switchOnAutomation(
        db,
        {
          automationId: rri(AUTOMATION),
          realm: ri(EDUCATION),
          user: ADMIN,
          declaration: read.declaration,
        },
        options(),
      );
      if (!result.ok) {
        throw new Error(`expected switch-on, got ${result.reason}`);
      }
    }

    test('a grant that covers the script writes it only until the automation is switched on', async function (assert) {
      await pointAt('policies/files');
      let before = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// before\n',
      );
      assert.strictEqual(
        before.status,
        204,
        `a grant on TsFileDef updates a script no automation has switched on: ${status(before)}`,
      );
      await writeSource('scripts/nightly.js', AUTH.admin(), SCRIPT);

      await switchOn();
      let source = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        source.status,
        404,
        `a card+source write is refused: ${status(source)}`,
      );
      let bytes = await writeBytes(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        bytes.status,
        404,
        `so is an octet-stream write: ${status(bytes)}`,
      );
      let viaAtomic = await atomic(AUTH.teacher(), {
        op: 'update',
        href: './scripts/nightly.js',
        text: '// grantee\n',
      });
      assert.strictEqual(
        viaAtomic.status,
        404,
        `and /_atomic: ${status(viaAtomic)}`,
      );
      let enveloped = await operations(AUTH.teacher(), {
        op: 'invoke',
        'boxel:name': 'update',
        href: `${EDUCATION}scripts/nightly.js`,
        data: { content: '// grantee\n' },
      });
      assert.strictEqual(
        enveloped.status,
        404,
        `and the operations envelope: ${status(enveloped)}`,
      );
      assert.strictEqual(
        await stored('scripts/nightly.js'),
        SCRIPT,
        'the script is untouched',
      );

      let other = await writeSource('styles.css', AUTH.teacher(), 'b {}');
      assert.strictEqual(
        other.status,
        204,
        `the same grant still updates a file no automation names: ${status(other)}`,
      );

      let paused = await pauseAutomation(
        db,
        { automationId: rri(AUTOMATION), user: ADMIN },
        options(),
      );
      assert.true(paused.ok, 'the automation pauses');
      let whilePaused = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        whilePaused.status,
        404,
        `a paused automation runs its script again once resumed, so the write is still refused: ${status(whilePaused)}`,
      );

      let admin = await writeSource(
        'scripts/nightly.js',
        AUTH.admin(),
        '// admin\n',
      );
      assert.strictEqual(
        admin.status,
        204,
        `a direct writer still changes the script: ${status(admin)}`,
      );
      assert.strictEqual(await stored('scripts/nightly.js'), '// admin\n');

      // The refusal is this rule's, not a grant that doesn't reach the script.
      let decisions: PolicyDecisionEvent[] = [];
      setPolicyDecisionSink((event) => decisions.push(event));
      try {
        await writeSource('scripts/nightly.js', AUTH.teacher(), '// again\n');
      } finally {
        setPolicyDecisionSink(undefined);
      }
      assert.deepEqual(
        decisions.map(({ outcome, reason }) => [outcome, reason]),
        [['deny', 'automation-script']],
        'the gate names the switched-on automation as the reason',
      );
    });

    test('explain answers for the script as the file it is, with the refusal a write gets', async function (assert) {
      await pointAt('policies/files');
      let script = `${EDUCATION}scripts/nightly.js`;
      let before = await explain({
        actor: TEACHER,
        target: script,
        operation: 'update',
      });
      assert.deepEqual(
        [before.target, before.decision, before.reason],
        [script, 'allowed', 'granted'],
        'a grant on TsFileDef admits an update of a script no automation has switched on',
      );

      await switchOn();
      let after = await explain({
        actor: TEACHER,
        target: script,
        operation: 'update',
      });
      assert.deepEqual(
        [after.decision, after.reason],
        ['denied', 'automation-script'],
        'the switched-on automation is named as the reason',
      );
      let atPath = await explain({
        actor: TEACHER,
        target: EDUCATION,
        operation: 'update',
        unstored: { type: TS_FILE_DEF, path: 'scripts/nightly.js' },
      });
      assert.deepEqual(
        [atPath.target, atPath.decision, atPath.reason],
        [script, 'denied', 'automation-script'],
        'a question naming the type at the script’s path is answered as the stored script is',
      );
      let written = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        written.status,
        404,
        `as the write itself is refused: ${status(written)}`,
      );

      let stylesheet = await explain({
        actor: TEACHER,
        target: `${EDUCATION}styles.css`,
        operation: 'update',
      });
      assert.deepEqual(
        [stylesheet.decision, stylesheet.reason],
        ['allowed', 'granted'],
        'a file whose extension names no file def of its own is explained as a file too',
      );
      let missing = await ask({
        actor: TEACHER,
        target: `${EDUCATION}scripts/missing.js`,
        operation: 'update',
      });
      assert.strictEqual(
        missing.status,
        404,
        `a path with nothing stored at it is still not found: ${status(missing)}`,
      );
    });

    test('explain answers about a card whose id carries a dot as the card', async function (assert) {
      let bulletin = `${EDUCATION}bulletins/term-2026.1`;
      let explained = await explain({
        actor: TEACHER,
        target: bulletin,
        operation: 'update',
      });
      assert.deepEqual(
        [explained.target, explained.decision, explained.reason],
        [bulletin, 'allowed', 'granted'],
        'the grant on Bulletin admits the update, so the id is judged as the card its index row holds',
      );
    });

    test('the capability check answers for the script as the file it is, with the refusal a write gets', async function (assert) {
      await pointAt('policies/files');
      let script = {
        target: `${EDUCATION}scripts/nightly.js`,
        operation: 'update',
      };
      let stylesheet = {
        target: `${EDUCATION}styles.css`,
        operation: 'update',
      };
      let missing = {
        target: `${EDUCATION}scripts/missing.js`,
        operation: 'update',
      };
      assert.deepEqual(
        await capabilities(AUTH.reader(), [script, stylesheet, missing]),
        [
          { allowed: true },
          { allowed: true },
          { allowed: false, reason: 'target-not-found' },
        ],
        'a grant on TsFileDef admits an update of a script no automation has switched on, a grant on FileDef one of a stylesheet, and a path with nothing stored at it is not found',
      );
      assert.deepEqual(
        await capabilities(AUTH.teacher(), [script, stylesheet, missing]),
        [{ allowed: true }, { allowed: true }, { allowed: false }],
        'a caller who may not read the realm gets the same answers, bare',
      );
      let written = await writeSource(
        'scripts/nightly.js',
        AUTH.reader(),
        '// reader\n',
      );
      assert.strictEqual(
        written.status,
        204,
        `as the write itself is admitted: ${status(written)}`,
      );

      await writeSource('scripts/nightly.js', AUTH.admin(), SCRIPT);
      await switchOn();
      // The check answers in the refused write's own error code. The gate's
      // reason for it, the switched-on automation, is explain's to report.
      assert.deepEqual(
        await capabilities(AUTH.reader(), [script, stylesheet]),
        [
          { allowed: false, reason: 'operation-not-permitted' },
          { allowed: true },
        ],
        'switching the automation on closes the script to the grant that admitted it, and leaves the stylesheet open',
      );
      assert.deepEqual(
        await capabilities(AUTH.teacher(), [script]),
        [{ allowed: false }],
        'and a caller who may not read the realm is refused, bare',
      );
      let refused = await writeSource(
        'scripts/nightly.js',
        AUTH.reader(),
        '// reader\n',
      );
      assert.strictEqual(
        refused.status,
        403,
        `as the write itself is refused: ${status(refused)}`,
      );
    });

    test('the capability check answers about a card whose id carries a dot as the card', async function (assert) {
      assert.deepEqual(
        await capabilities(AUTH.teacher(), [
          { target: `${EDUCATION}bulletins/term-2026.1`, operation: 'update' },
        ]),
        [{ allowed: true }],
        'the grant on Bulletin admits the update, so the id is judged as the card its index row holds',
      );
    });

    test('a card that doesn’t read as a declaration keeps its script closed to a grant', async function (assert) {
      await pointAt('policies/files');
      await switchOn();
      await education.write(
        'automations/nightly.json',
        automationCard({ expression: 'not a schedule' }),
      );
      await education.indexing();
      let written = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        written.status,
        404,
        `the automation stays switched on and runs the script once its card reads again: ${status(written)}`,
      );
      assert.strictEqual(await stored('scripts/nightly.js'), SCRIPT);

      // A card whose index row is an error carries no document there; its
      // stored document still names the script.
      let unindexable = JSON.parse(automationCard()) as {
        data: { meta: { adoptsFrom: unknown } };
      };
      unindexable.data.meta.adoptsFrom = {
        module: '../missing-module',
        name: 'Missing',
      };
      await education.write(
        'automations/nightly.json',
        JSON.stringify(unindexable),
      );
      await education.indexing();
      let erroring = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        erroring.status,
        404,
        `so is a card whose index row is an error: ${status(erroring)}`,
      );
      assert.strictEqual(await stored('scripts/nightly.js'), SCRIPT);
    });

    test('the script the index names is closed to a grant while the stored card names another', async function (assert) {
      await pointAt('policies/files');
      await switchOn();
      // A run reads its declaration from the index, so the script the index
      // names stays closed even once the stored card names another file.
      await educationFiles.write(
        'automations/nightly.json',
        automationCard({ script: '../scripts/other.js' }),
      );
      assert.true(
        (await stored('automations/nightly.json'))?.includes(
          '../scripts/other.js',
        ),
        'the stored card names another script',
      );
      let written = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        written.status,
        404,
        `the indexed script is refused: ${status(written)}`,
      );
      assert.strictEqual(await stored('scripts/nightly.js'), SCRIPT);
    });

    test('a script link spelled with a query names the file a write targets', async function (assert) {
      await pointAt('policies/files');
      await education.write(
        'automations/nightly.json',
        automationCard({ script: '../scripts/nightly.js?v=1' }),
      );
      await education.indexing();
      await switchOn();
      let written = await writeSource(
        'scripts/nightly.js',
        AUTH.teacher(),
        '// grantee\n',
      );
      assert.strictEqual(
        written.status,
        404,
        `the run reads scripts/nightly.js, so the write is refused: ${status(written)}`,
      );
      assert.strictEqual(await stored('scripts/nightly.js'), SCRIPT);
    });
  });
});

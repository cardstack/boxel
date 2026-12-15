import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { Test, SuperTest, Response } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import { rri, SupportedMimeType } from '@cardstack/runtime-common';
import type {
  CompiledRealmPolicy,
  LocalPath,
  QueuePublisher,
  QueueRunner,
  Realm,
} from '@cardstack/runtime-common';
import {
  isOperationFailure,
  runOperation,
  type CapabilityAnswer,
  type PolicyExplanation,
  type PolicyValidation,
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

// A grant whose `paths` limit it to some realm paths (ADR 038). The Education
// realm holds `Post` cards in and around `blog/`, and its policy card lives in
// an Org realm. A teacher holds no permission on the Education realm, so the
// realm ACL declines every request they make, and a reader may read it but
// not write it, so their writes reach the policy too.
const EDUCATION = 'http://127.0.0.1:4444/education/';
const ORG = 'http://127.0.0.1:4444/org/';
const POLICY_CARD = `${ORG}policies/education`;
const ADMIN = '@education-admin:localhost';
const ORG_ADMIN = '@org-admin:localhost';
const READER = '@reader:localhost';
const TEACHER = '@teacher:localhost';
// Reads both realms, so they may ask the policy card what it decides.
const IT_ADMIN = '@it-admin:localhost';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};
const POST = { module: `${EDUCATION}post`, name: 'Post' };
const FILE_DEF = { module: rri('@cardstack/base/card-api'), name: 'FileDef' };
const CARD_DEF = { module: rri('@cardstack/base/card-api'), name: 'CardDef' };

const POST_MODULE = `
  import { contains, field, linksToMany, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Post extends CardDef {
    @field title = contains(StringField);
    @field related = linksToMany(() => Post);
  }
`;

// `Submission` declares creates that store their cards in the directory a
// realm setting names, one of which lets any caller name the card's path.
// `Memo` declares its own `create`, which the card+json `POST` carries out,
// with a directory of its own.
const SUBMISSION_MODULE = `
  import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { bxl, operation, params } from "@cardstack/base/operations";
  export class Submission extends CardDef {
    @field title = contains(StringField);
    @field previous = linksTo(() => Submission);
    @operation static submit = {
      base: 'create',
      of: () => Submission,
      params: { title: StringField },
      fill: { title: params('title') },
      directory: { setting: 'submissionDirectory', default: 'submissions/' },
    };
    @operation static submitAt = {
      base: 'create',
      of: () => Submission,
      params: { title: StringField },
      fill: { title: params('title') },
      directory: { setting: 'submissionDirectory', default: 'submissions/' },
      allowCreationPath: true,
    };
  }
  export class Memo extends CardDef {
    @field title = contains(StringField);
    @operation static create = {
      base: 'create',
      of: () => Memo,
      params: { title: StringField },
      input: bxl\`{title: (.attributes.title // .title)}\`,
      fill: { title: params('title') },
      directory: { setting: 'memoDirectory', default: 'memos/' },
    };
  }
`;
const SUBMISSION = { module: `${EDUCATION}submission`, name: 'Submission' };
const MEMO = { module: `${EDUCATION}submission`, name: 'Memo' };

type Grant = { operation: string; where?: unknown; paths?: unknown };
type Rule = {
  targetType: { module: string; name: string };
  paths?: unknown;
  grants: Grant[];
};

// `read`, `update` and `create` on posts under `blog/`, and a search that
// finds posts under `blog/` and `with space/`. Files under `notes/` and
// `styles/` can be downloaded.
const RULES: Rule[] = [
  {
    targetType: POST,
    grants: [
      { operation: 'read', paths: ['blog/'] },
      { operation: 'update', paths: ['blog/'] },
      { operation: 'create', paths: ['blog/'] },
      { operation: 'query', paths: ['blog/', 'with%20space/'] },
    ],
  },
  {
    targetType: FILE_DEF,
    grants: [{ operation: 'readSource', paths: ['notes/', 'styles/'] }],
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

function post(title: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { title },
      meta: { adoptsFrom: { module: rri(POST.module), name: 'Post' } },
    },
  });
}

function postDocument(title: string, lid?: string) {
  return {
    type: 'card',
    ...(lid ? { lid } : {}),
    attributes: { title },
    meta: { adoptsFrom: { module: rri(POST.module), name: 'Post' } },
  };
}

function invoke(
  name: string,
  rest: { href?: string; data?: unknown; 'boxel:creationPath'?: string } = {},
) {
  return { op: 'invoke', 'boxel:name': name, ...rest };
}

function submissionDocument(
  title: string,
  rest: { lid?: string; relationships?: unknown } = {},
) {
  return {
    type: 'card',
    ...rest,
    attributes: { title },
    meta: {
      adoptsFrom: { module: rri(SUBMISSION.module), name: 'Submission' },
    },
  };
}

// A declared create on `Submission`, whose payload is its params. Its type is
// named the way a base create names it, on the resource it would mint.
function submit(
  name: 'submit' | 'submitAt',
  title: string,
  rest: { lid?: string; creationPath?: string } = {},
) {
  return invoke(name, {
    data: {
      title,
      ...(rest.lid ? { lid: rest.lid } : {}),
      meta: {
        adoptsFrom: { module: rri(SUBMISSION.module), name: 'Submission' },
      },
    },
    ...(rest.creationPath ? { 'boxel:creationPath': rest.creationPath } : {}),
  });
}

function createdIds(response: Response): string[] {
  return (response.body as { 'atomic:results': { data: { id: string } }[] })[
    'atomic:results'
  ].map(({ data }) => data.id);
}

const IN_BLOG = `${EDUCATION}blog/Post/1`;
const IN_BLOG_OLD = `${EDUCATION}blog-old/Post/2`;
const BLOG_JSON = `${EDUCATION}blog`;
const IN_DRAFTS = `${EDUCATION}drafts/Post/3`;
const WITH_SPACE = `${EDUCATION}with%20space/Post/5`;
const IN_NEWS = `${EDUCATION}news/Post/6`;
const NOTE_FILE = `${EDUCATION}notes/readme.txt`;
const OTHER_FILE = `${EDUCATION}misc/other.txt`;

module(basename(import.meta.filename), function (hooks) {
  let education: Realm;
  let org: Realm;
  let request: SuperTest<Test>;
  let server: Server;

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
            // `quarantine/` itself isn't ignored, only the directories cards
            // of these types are stored in beneath it.
            '.gitignore':
              'ignored/\nquarantine/Post/\nquarantine/Submission/\n',
            'post.gts': POST_MODULE,
            'submission.gts': SUBMISSION_MODULE,
            'blog/Post/1.json': post('In the blog'),
            'blog-old/Post/2.json': post('In the old blog'),
            'blog.json': post('Beside the blog'),
            'drafts/Post/3.json': post('A draft'),
            'ignored/Post/4.json': post('Ignored'),
            'with space/Post/5.json': post('In a directory with a space'),
            'news/Post/6.json': post('In the news'),
            'notes/readme.txt': 'Read me',
            'misc/other.txt': 'Something else',
            'styles/site.css': 'body { margin: 0; }',
            // A policy card stored in the governed realm, which no grant
            // reaches wherever it is.
            'policies/other.json': policyCard([]),
          },
          permissions: {
            [ADMIN]: ['read', 'write', 'realm-owner'],
            [READER]: ['read'],
            [IT_ADMIN]: ['read'],
          },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/education.json': policyCard(RULES),
          },
          permissions: {
            [ORG_ADMIN]: ['read', 'write', 'realm-owner'],
            [IT_ADMIN]: ['read'],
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
    realm: Realm,
    user: string,
    permissions: Parameters<typeof createJWT>[2] = [],
  ) {
    return `Bearer ${createJWT(realm, user, permissions)}`;
  }

  const AUTH = {
    admin: () => bearer(education, ADMIN, ['read', 'write', 'realm-owner']),
    reader: () => bearer(education, READER, ['read']),
    teacher: () => bearer(education, TEACHER),
    itAdmin: () => bearer(org, IT_ADMIN, ['read']),
  };

  function path(url: string) {
    return new URL(url).pathname;
  }

  async function usePolicy(rules: Rule[]) {
    await org.write('policies/education.json', policyCard(rules));
    await org.indexing();
  }

  // The Education realm's settings, which `realmConfig()` reads and a
  // declared directory is read from.
  async function useSettings(config: Record<string, unknown>) {
    await education.write(
      'realm.json',
      realmConfigCardJSON({ name: 'Education', policy: POLICY_CARD, config }),
    );
    await education.indexing();
  }

  async function stored(localPath: string): Promise<boolean> {
    return (
      (await education.operationCore.readFileAsText(localPath as LocalPath)) !==
      undefined
    );
  }

  function postMemo(directory: string, auth: string, title: string) {
    return request
      .post(`${path(EDUCATION)}${directory}`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', auth)
      .send(
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { title },
            meta: { adoptsFrom: { module: rri(MEMO.module), name: 'Memo' } },
          },
        }),
      );
  }

  // The realm reads its ignore rules when it indexes from scratch, which a
  // realm booted from the template database hasn't done.
  async function readIgnoreFiles() {
    await education.fullIndex();
  }

  function getCard(url: string, auth: string) {
    return request
      .get(path(url))
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', auth);
  }

  function patchCard(url: string, auth: string, title: string) {
    return request
      .patch(path(url))
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', auth)
      .send(JSON.stringify({ data: postDocument(title) }));
  }

  function postCard(directory: string, auth: string, title: string) {
    return request
      .post(`${path(EDUCATION)}${directory}`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', auth)
      .send(JSON.stringify({ data: postDocument(title) }));
  }

  function operations(auth: string, ...entries: unknown[]) {
    return request
      .post(`${path(EDUCATION)}_operations`)
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set('Authorization', auth)
      .send(JSON.stringify({ 'boxel:operations': entries }));
  }

  function update(href: string, title: string) {
    return invoke('update', { href, data: postDocument(title) });
  }

  function errorCode(response: Response) {
    return (response.body as { errors?: { code?: string }[] }).errors?.[0]
      ?.code;
  }

  // The gate's refusal to a caller who may read the realm: a 403, which the
  // operations envelope also names by its code. A card+json route answers
  // it with the status alone.
  function assertNotPermitted(
    assert: Assert,
    response: Response,
    label: string,
  ) {
    assert.strictEqual(response.status, 403, `${label}: status`);
    if (
      (response.get('content-type') ?? '').startsWith(
        SupportedMimeType.BoxelOperations,
      )
    ) {
      assert.strictEqual(
        errorCode(response),
        'operation-not-permitted',
        `${label}: the gate's refusal`,
      );
    }
  }

  async function titleOf(url: string) {
    let response = await getCard(url, AUTH.admin());
    return (response.body as { data: { attributes: { title: string } } }).data
      .attributes.title;
  }

  function readSource(url: string) {
    return runOperation(education.operationCore, {
      target: { kind: 'instance' as const, url },
      name: 'readSource',
      actor: TEACHER,
      clientRequestId: 'paths-test',
      coarseDeclined: true,
    });
  }

  async function served(url: string): Promise<boolean> {
    try {
      await readSource(url);
      return true;
    } catch (e: unknown) {
      if (isOperationFailure(e)) {
        return false;
      }
      throw e;
    }
  }

  async function searchIds(auth: string, payload: object): Promise<string[]> {
    let response = await request
      .post(`${path(EDUCATION)}_search`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Content-Type', 'application/json')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Authorization', auth)
      .send(payload);
    if (response.status !== 200) {
      throw new Error(`search answered ${response.status}: ${response.text}`);
    }
    return (response.body as { data: { id: string }[] }).data
      .map(({ id }) => id)
      .sort();
  }

  async function explanation(
    question: Record<string, unknown>,
  ): Promise<PolicyExplanation> {
    let response = await request
      .post(`${path(ORG)}_operations`)
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set('Authorization', AUTH.itAdmin())
      .send(
        JSON.stringify({
          'boxel:operations': [
            invoke('explain', { href: POLICY_CARD, data: question }),
          ],
        }),
      );
    if (response.status !== 200) {
      throw new Error(`explain answered ${response.status}: ${response.text}`);
    }
    return (response.body as { 'atomic:results': PolicyExplanation[] })[
      'atomic:results'
    ][0];
  }

  // What the policy card reports of itself when the IT admin asks it to
  // validate.
  // Or, given Education's config card, what it reports through
  // `validatePolicy` of the policy its pointer names, asked by the IT admin,
  // who reads both realms that compiling reads.
  async function validation(
    card: string = POLICY_CARD,
  ): Promise<PolicyValidation> {
    let ofConfig = card.startsWith(EDUCATION);
    let response = await request
      .post(`${path(ofConfig ? EDUCATION : ORG)}_operations`)
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set(
        'Authorization',
        ofConfig ? bearer(education, IT_ADMIN, ['read']) : AUTH.itAdmin(),
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            invoke(ofConfig ? 'validatePolicy' : 'validate', { href: card }),
          ],
        }),
      );
    if (response.status !== 200) {
      throw new Error(`validate answered ${response.status}: ${response.text}`);
    }
    return (response.body as { 'atomic:results': PolicyValidation[] })[
      'atomic:results'
    ][0];
  }

  async function compiled(): Promise<CompiledRealmPolicy> {
    let policy = await education.getCompiledPolicy();
    if (!policy) {
      throw new Error('the Education realm names no policy');
    }
    return policy;
  }

  module('updates', function () {
    test('an update is admitted inside the grant’s paths and refused outside them', async function (assert) {
      let inside = await patchCard(IN_BLOG, AUTH.reader(), 'Edited');
      assert.strictEqual(inside.status, 200, 'under blog/');
      assert.strictEqual(await titleOf(IN_BLOG), 'Edited');

      assertNotPermitted(
        assert,
        await patchCard(IN_DRAFTS, AUTH.reader(), 'Edited'),
        'under drafts/',
      );
      assert.strictEqual(await titleOf(IN_DRAFTS), 'A draft');
    });

    test('`blog/` admits neither `blog-old/` nor `blog.json`', async function (assert) {
      assertNotPermitted(
        assert,
        await patchCard(IN_BLOG_OLD, AUTH.reader(), 'Edited'),
        'blog-old/',
      );
      assertNotPermitted(
        assert,
        await patchCard(BLOG_JSON, AUTH.reader(), 'Edited'),
        'blog.json',
      );
      assert.strictEqual(await titleOf(IN_BLOG_OLD), 'In the old blog');
      assert.strictEqual(await titleOf(BLOG_JSON), 'Beside the blog');
    });

    test('a write outside every grant’s paths is refused before anything about the target is read', async function (assert) {
      let before = education.__testOnlyPolicyTargetReads();
      let response = await patchCard(IN_DRAFTS, AUTH.teacher(), 'Edited');
      assert.strictEqual(
        response.status,
        404,
        'refused as a card that is not there, to a caller who may not read the realm',
      );
      assert.strictEqual(
        education.__testOnlyPolicyTargetReads(),
        before,
        'no index row and no stored bytes were read',
      );

      let inside = await patchCard(IN_BLOG, AUTH.teacher(), 'Edited');
      assert.strictEqual(inside.status, 200, 'the same write under blog/');
      assert.true(
        education.__testOnlyPolicyTargetReads() > before,
        'which reads the card it writes',
      );
    });

    test('a batch with one entry outside the grant’s paths writes nothing', async function (assert) {
      let response = await operations(
        AUTH.reader(),
        update(IN_BLOG, 'Edited in a batch'),
        update(IN_DRAFTS, 'Edited in a batch'),
      );
      assertNotPermitted(assert, response, 'the batch');
      assert.strictEqual(await titleOf(IN_BLOG), 'In the blog');
      assert.strictEqual(await titleOf(IN_DRAFTS), 'A draft');
    });
  });

  module('creates', function () {
    test('a create is judged where its card will be stored', async function (assert) {
      let inside = await postCard('blog/', AUTH.reader(), 'New post');
      assert.strictEqual(inside.status, 201, 'a POST to blog/');
      let id = (inside.body as { data: { id: string } }).data.id;
      assert.true(
        id.startsWith(`${EDUCATION}blog/Post/`),
        `stored under blog/: ${id}`,
      );

      assertNotPermitted(
        assert,
        await postCard('drafts/', AUTH.reader(), 'New draft'),
        'a POST to drafts/',
      );
      assertNotPermitted(
        assert,
        await postCard('', AUTH.reader(), 'New post at the root'),
        'a POST to the root, which stores the card at Post/',
      );
    });

    test('a create that names its id is matched on the file it will be stored at', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          grants: [{ operation: 'create', paths: ['Post/welcome.json'] }],
        },
      ]);
      let admitted = await operations(
        AUTH.reader(),
        invoke('create', { data: postDocument('Welcome', 'welcome') }),
      );
      assert.strictEqual(admitted.status, 200, `the file the grant names`);

      assertNotPermitted(
        assert,
        await operations(
          AUTH.reader(),
          invoke('create', { data: postDocument('Other', 'other') }),
        ),
        'another file beside it',
      );
      assertNotPermitted(
        assert,
        await operations(
          AUTH.reader(),
          invoke('create', { data: postDocument('No id') }),
        ),
        'a card whose id the realm picks, which a one-file grant never admits',
      );
    });

    test('a caller who may not read the realm creates at the root, and a grant covering it admits them', async function (assert) {
      let refused = await operations(
        AUTH.teacher(),
        invoke('create', { data: postDocument('From outside') }),
      );
      assert.strictEqual(
        refused.status,
        404,
        'the root is outside blog/, and the refusal says nothing is there',
      );

      await usePolicy([
        {
          targetType: POST,
          grants: [{ operation: 'create', paths: ['Post/'] }],
        },
      ]);
      let admitted = await operations(
        AUTH.teacher(),
        invoke('create', { data: postDocument('From outside') }),
      );
      assert.strictEqual(admitted.status, 200, 'a grant on Post/ admits it');
    });
  });

  // A create may name the path its card is stored at, which the gate judges it
  // at (ADR 038 §1.4).
  module('creation paths', function () {
    test('a create lands at its creation path with no type directory, judged there, and a later entry links to it by its local id', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          grants: [{ operation: 'create', paths: ['blog/'] }],
        },
      ]);
      let response = await operations(
        AUTH.reader(),
        invoke('create', {
          'boxel:creationPath': 'blog/my-first-post',
          data: submissionDocument('First', { lid: 'first' }),
        }),
        invoke('create', {
          'boxel:creationPath': 'blog/my-second-post',
          data: submissionDocument('Second', {
            relationships: {
              previous: { data: { type: 'card', lid: 'first' } },
            },
          }),
        }),
      );
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(createdIds(response), [
        `${EDUCATION}blog/my-first-post`,
        `${EDUCATION}blog/my-second-post`,
      ]);
      assert.true(
        await stored('blog/my-first-post.json'),
        'stored at the path',
      );
      let second = JSON.parse(
        (await education.operationCore.readFileAsText(
          'blog/my-second-post.json' as LocalPath,
        )) ?? '{}',
      );
      assert.strictEqual(
        new URL(
          second.data.relationships.previous.links.self,
          `${EDUCATION}blog/my-second-post`,
        ).href,
        `${EDUCATION}blog/my-first-post`,
        'the link by local id names the card at its creation path',
      );

      assertNotPermitted(
        assert,
        await operations(
          AUTH.reader(),
          invoke('create', {
            'boxel:creationPath': 'drafts/my-post',
            data: submissionDocument('Elsewhere'),
          }),
        ),
        'a creation path outside the grant’s paths',
      );
    });

    test('a create at a taken path is refused, and nothing in the batch lands', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          grants: [{ operation: 'create', paths: ['blog/'] }],
        },
      ]);
      let response = await operations(
        AUTH.reader(),
        invoke('create', {
          'boxel:creationPath': 'blog/fresh',
          data: submissionDocument('Fresh'),
        }),
        invoke('create', {
          'boxel:creationPath': 'blog/Post/1',
          data: submissionDocument('Over a stored post'),
        }),
      );
      assert.strictEqual(response.status, 409, response.text);
      assert.false(
        await stored('blog/fresh.json'),
        'the first entry is not written',
      );
      assert.strictEqual(
        await titleOf(IN_BLOG),
        'In the blog',
        'the stored card is unchanged',
      );
    });

    test('a creation path that is not a path in the realm is refused', async function (assert) {
      for (let creationPath of [
        '../outside',
        'blog/%2E%2E/escape',
        'blog//post',
        'blog/./post',
      ]) {
        let response = await operations(
          AUTH.admin(),
          invoke('create', {
            'boxel:creationPath': creationPath,
            data: submissionDocument('Nowhere'),
          }),
        );
        assert.strictEqual(response.status, 400, `"${creationPath}"`);
        assert.strictEqual(errorCode(response), 'invalid-params');
      }
      let read = await operations(
        AUTH.admin(),
        invoke('read', { href: IN_BLOG, 'boxel:creationPath': 'blog/x' }),
      );
      assert.strictEqual(read.status, 400, 'a creation path on a read');
    });

    test('a caller who can’t read the realm names a creation path only through a declared create that allows it', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          paths: ['submissions/'],
          grants: [
            { operation: 'create' },
            { operation: 'submit' },
            { operation: 'submitAt' },
          ],
        },
      ]);
      let base = await operations(
        AUTH.teacher(),
        invoke('create', {
          'boxel:creationPath': 'submissions/mine',
          data: submissionDocument('Through the base create'),
        }),
      );
      assert.strictEqual(base.status, 404, 'the base create allows none');
      let declared = await operations(
        AUTH.teacher(),
        submit('submit', 'Through submit', {
          creationPath: 'submissions/mine',
        }),
      );
      assert.strictEqual(declared.status, 404, 'nor does `submit`');
      assert.false(await stored('submissions/mine.json'));

      let allowed = await operations(
        AUTH.teacher(),
        submit('submitAt', 'Entry 17', {
          creationPath: 'submissions/2026/entry-17',
        }),
      );
      assert.strictEqual(allowed.status, 200, allowed.text);
      assert.deepEqual(createdIds(allowed), [
        `${EDUCATION}submissions/2026/entry-17`,
      ]);

      let outside = await operations(
        AUTH.teacher(),
        submit('submitAt', 'In the blog', { creationPath: 'blog/entry-17' }),
      );
      assert.strictEqual(outside.status, 404, 'outside the grant’s paths');

      let taken = await operations(
        AUTH.teacher(),
        submit('submitAt', 'Again', {
          creationPath: 'submissions/2026/entry-17',
        }),
      );
      assert.strictEqual(
        taken.status,
        409,
        'a taken path inside the grant’s paths is refused as taken',
      );
    });

    test('with a grant that has no path limit, the batch refuses a creation path the create doesn’t allow', async function (assert) {
      await usePolicy([
        { targetType: SUBMISSION, grants: [{ operation: 'create' }] },
      ]);
      let response = await operations(
        AUTH.teacher(),
        invoke('create', {
          'boxel:creationPath': 'anywhere',
          data: submissionDocument('Anywhere'),
        }),
      );
      // A caller who can't read the realm is told of a refusal as if there
      // were no such target.
      assert.strictEqual(response.status, 404, response.text);
      assert.strictEqual(errorCode(response), 'target-not-found');
      assert.false(await stored('anywhere.json'));
    });
  });

  // A declared create names the directory its cards land in, as a realm
  // setting and a default (ADR 038 §1.4).
  module('declared directories', function () {
    test('a caller who can’t read the realm creates in the declared directory, with an id the realm picks', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          paths: ['submissions/'],
          grants: [{ operation: 'submit' }],
        },
      ]);
      let response = await operations(
        AUTH.teacher(),
        submit('submit', 'Hello', { lid: 'mine' }),
      );
      assert.strictEqual(response.status, 200, response.text);
      let [id] = createdIds(response);
      assert.true(
        id.startsWith(`${EDUCATION}submissions/Submission/`),
        `stored in the declared directory: ${id}`,
      );
      assert.notStrictEqual(
        id,
        `${EDUCATION}submissions/Submission/mine`,
        'under an id the realm picked',
      );

      await usePolicy([
        {
          targetType: SUBMISSION,
          paths: ['Submission/'],
          grants: [{ operation: 'submit' }],
        },
      ]);
      let atRoot = await operations(AUTH.teacher(), submit('submit', 'Root'));
      assert.strictEqual(
        atRoot.status,
        404,
        'a grant on the root’s Submission/ doesn’t cover the declared directory the card lands in',
      );
    });

    test('a realm.json change has the policy drop the issue on a grant that misses the declared directory, and record it again, while a validate of the policy card in Org judges it by no realm’s settings', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          grants: [{ operation: 'submit', paths: ['inbox/'] }],
        },
      ]);
      let missing = async () =>
        (await compiled()).issues
          .filter(({ code }) => code === 'grant-misses-declared-directory')
          .map(({ path }) => path);
      assert.deepEqual(
        await missing(),
        ['rules[0].grants[0].paths'],
        'the default directory is outside the grant’s paths',
      );

      await useSettings({ submissionDirectory: 'inbox/' });
      assert.deepEqual(await missing(), [], 'the setting moved it inside');
      assert.false(
        (await validation()).issues.some(
          ({ code }) => code === 'grant-misses-declared-directory',
        ),
        'Org, which holds the card and doesn’t set the directory, is not the realm it governs',
      );

      await useSettings({ submissionDirectory: 'submissions/' });
      assert.deepEqual(
        await missing(),
        ['rules[0].grants[0].paths'],
        'moving it back records the issue again',
      );
      assert.deepEqual(
        (await validation(`${EDUCATION}realm`)).issues
          .filter(({ code }) => code === 'grant-misses-declared-directory')
          .map(({ path }) => path),
        ['rules[0].grants[0].paths'],
        'a validate of Education’s config card judges the policy by Education’s settings',
      );
    });

    test('the declared directory follows the realm setting, and a setting that isn’t a directory refuses the create', async function (assert) {
      await usePolicy([
        { targetType: SUBMISSION, grants: [{ operation: 'submit' }] },
      ]);
      let absent = await operations(AUTH.reader(), submit('submit', 'Absent'));
      assert.strictEqual(absent.status, 200, absent.text);
      assert.true(
        createdIds(absent)[0].startsWith(`${EDUCATION}submissions/Submission/`),
        'the default directory, with the setting absent',
      );

      await useSettings({ submissionDirectory: 'inbox/' });
      let set = await operations(AUTH.reader(), submit('submit', 'Set'));
      assert.strictEqual(set.status, 200, set.text);
      assert.true(
        createdIds(set)[0].startsWith(`${EDUCATION}inbox/Submission/`),
        'the setting’s directory',
      );

      for (let setting of ['../x', 'inbox', 42]) {
        await useSettings({ submissionDirectory: setting });
        let refused = await operations(
          AUTH.reader(),
          submit('submit', 'Refused'),
        );
        assert.strictEqual(refused.status, 400, `${JSON.stringify(setting)}`);
        let detail =
          (refused.body as { errors?: { detail?: string }[] }).errors?.[0]
            ?.detail ?? '';
        assert.true(
          detail.includes('"submissionDirectory"'),
          `the error names the setting: ${detail}`,
        );
      }

      await readIgnoreFiles();
      await useSettings({ submissionDirectory: 'ignored/' });
      let ignored = await operations(
        AUTH.reader(),
        submit('submit', 'Ignored'),
      );
      assert.strictEqual(ignored.status, 400, 'a directory the realm ignores');

      // The realm picks the card's id, and ignores the directory its file is
      // stored in though not the one the setting names.
      await useSettings({ submissionDirectory: 'quarantine/' });
      let quarantined = await operations(
        AUTH.reader(),
        submit('submit', 'Quarantined'),
      );
      assert.strictEqual(quarantined.status, 400, quarantined.text);
      let quarantinedDetail =
        (quarantined.body as { errors?: { detail?: string }[] }).errors?.[0]
          ?.detail ?? '';
      assert.true(
        quarantinedDetail.includes('"submissionDirectory"'),
        `the error names the setting: ${quarantinedDetail}`,
      );
    });

    test('a reader admitted by a grant with paths is told the setting, and a caller who can’t read the realm only that there is no such target', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          grants: [{ operation: 'submit', paths: ['submissions/'] }],
        },
      ]);
      await useSettings({ submissionDirectory: '../x' });
      let reader = await operations(AUTH.reader(), submit('submit', 'Reader'));
      assert.strictEqual(reader.status, 400, reader.text);
      let detail =
        (reader.body as { errors?: { detail?: string }[] }).errors?.[0]
          ?.detail ?? '';
      assert.true(
        detail.includes('"submissionDirectory"'),
        `the error names the setting: ${detail}`,
      );
      // A caller who can't read the realm is told of a refusal as if there
      // were no such target.
      let teacher = await operations(
        AUTH.teacher(),
        submit('submit', 'Teacher'),
      );
      assert.strictEqual(teacher.status, 404, teacher.text);
      assert.strictEqual(errorCode(teacher), 'target-not-found');
    });

    test('a caller who can read the realm gets the declared directory unless they name one', async function (assert) {
      await usePolicy([
        { targetType: MEMO, grants: [{ operation: 'create' }] },
      ]);
      let atRoot = await postMemo('', AUTH.reader(), 'At the root');
      assert.strictEqual(atRoot.status, 201, atRoot.text);
      let rootId = (atRoot.body as { data: { id: string } }).data.id;
      assert.true(
        rootId.startsWith(`${EDUCATION}memos/Memo/`),
        `a POST to the root lands in the declared directory: ${rootId}`,
      );

      let inBlog = await postMemo('blog/', AUTH.reader(), 'In the blog');
      assert.strictEqual(inBlog.status, 201, inBlog.text);
      let blogId = (inBlog.body as { data: { id: string } }).data.id;
      assert.true(
        blogId.startsWith(`${EDUCATION}blog/Memo/`),
        `a POST to blog/ lands in blog/: ${blogId}`,
      );
    });

    test('_capabilities judges a declared create where its card lands', async function (assert) {
      let check = async () => {
        let response = await request
          .post(`${path(EDUCATION)}_capabilities`)
          .set('Accept', SupportedMimeType.JSON)
          .set('Content-Type', SupportedMimeType.JSON)
          .set('Authorization', AUTH.teacher())
          .send({ checks: [{ target: SUBMISSION, operation: 'submit' }] });
        assert.strictEqual(response.status, 200, response.text);
        return (response.body as { checks: CapabilityAnswer[] }).checks[0]
          .allowed;
      };
      await usePolicy([
        {
          targetType: SUBMISSION,
          paths: ['submissions/'],
          grants: [{ operation: 'submit' }],
        },
      ]);
      assert.true(await check(), 'a grant on the declared directory');

      await usePolicy([
        {
          targetType: SUBMISSION,
          paths: ['Submission/'],
          grants: [{ operation: 'submit' }],
        },
      ]);
      assert.false(await check(), 'a grant on the root');
    });
  });

  module('verbatim writes', function () {
    // A card's document written as is, through `/_atomic`, at a realm path.
    function atomic(
      auth: string,
      op: 'add' | 'update',
      local: string,
      title: string,
    ) {
      return request
        .post(`${path(EDUCATION)}_atomic`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth)
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op,
                href: `./${local}`,
                data: (JSON.parse(post(title)) as { data: unknown }).data,
              },
            ],
          }),
        );
    }

    test('a verbatim write is matched at the path it writes', async function (assert) {
      let updated = await atomic(
        AUTH.reader(),
        'update',
        'blog/Post/1.json',
        'Rewritten',
      );
      assert.strictEqual(updated.status, 201, 'an update under blog/');
      // `/_atomic` answers once its writes are durable, before they're indexed.
      await education.incrementalIndexing();
      assert.strictEqual(await titleOf(IN_BLOG), 'Rewritten');
      assertNotPermitted(
        assert,
        await atomic(
          AUTH.reader(),
          'update',
          'drafts/Post/3.json',
          'Rewritten',
        ),
        'an update under drafts/',
      );

      let added = await atomic(
        AUTH.reader(),
        'add',
        'blog/Post/added.json',
        'Added',
      );
      assert.strictEqual(added.status, 201, 'a create under blog/');
      assertNotPermitted(
        assert,
        await atomic(AUTH.reader(), 'add', 'drafts/Post/added.json', 'Added'),
        'a create under drafts/',
      );
      assert.strictEqual(
        (await getCard(`${EDUCATION}drafts/Post/added`, AUTH.admin())).status,
        404,
        'which wrote nothing',
      );
    });

    test('a verbatim create carried out by a declared create lands in its declared directory, judged there', async function (assert) {
      await usePolicy([
        {
          targetType: MEMO,
          grants: [{ operation: 'create', paths: ['memos/'] }],
        },
      ]);
      let response = await request
        .post(`${path(EDUCATION)}_atomic`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', AUTH.reader())
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'add',
                href: './blog/Memo/written-here.json',
                data: {
                  type: 'card',
                  attributes: { title: 'Verbatim' },
                  meta: {
                    adoptsFrom: { module: rri(MEMO.module), name: 'Memo' },
                  },
                },
              },
            ],
          }),
        );
      assert.strictEqual(response.status, 201, response.text);
      let id = (
        JSON.parse(response.text) as {
          'atomic:results': { data: { id: string } }[];
        }
      )['atomic:results'][0].data.id;
      assert.true(
        id.startsWith(`${EDUCATION}memos/Memo/`),
        `stored in the declared directory: ${id}`,
      );
      assert.false(
        await stored('blog/Memo/written-here.json'),
        'not at the path the write named',
      );
    });

    test('a verbatim write outside every grant’s paths reads nothing stored there', async function (assert) {
      let before = education.__testOnlyPolicyTargetReads();
      let response = await atomic(
        AUTH.teacher(),
        'update',
        'drafts/Post/3.json',
        'Rewritten',
      );
      assert.strictEqual(
        response.status,
        404,
        'refused as a card that is not there, to a caller who may not read the realm',
      );
      assert.strictEqual(
        education.__testOnlyPolicyTargetReads(),
        before,
        'what the path holds was never read',
      );
      assert.strictEqual(await titleOf(IN_DRAFTS), 'A draft');
    });
  });

  module('files and paths out of reach', function () {
    test('a file is matched by its own path', async function (assert) {
      let before = education.__testOnlyPolicyTargetReads();
      assert.false(await served(OTHER_FILE), 'a file outside notes/');
      assert.strictEqual(
        education.__testOnlyPolicyTargetReads(),
        before,
        'refused without reading its bytes',
      );
      assert.true(await served(NOTE_FILE), 'a file under notes/');
      assert.true(
        await served(`${EDUCATION}styles/site.css`),
        'a file is read at its own path whatever its extension, under styles/',
      );
    });

    test('a grant on `/` reaches neither the realm’s config card, a policy card, nor a path the realm ignores', async function (assert) {
      await usePolicy([
        {
          targetType: CARD_DEF,
          grants: [
            { operation: 'read', paths: ['/'] },
            { operation: 'create', paths: ['/'] },
          ],
        },
        {
          targetType: FILE_DEF,
          grants: [{ operation: 'readSource', paths: ['/'] }],
        },
      ]);
      await readIgnoreFiles();

      assert.strictEqual(
        (await getCard(IN_DRAFTS, AUTH.teacher())).status,
        200,
        'the grant reaches a card anywhere else',
      );
      assert.strictEqual(
        (await getCard(`${EDUCATION}realm`, AUTH.teacher())).status,
        404,
        'not the config card',
      );
      assert.strictEqual(
        (await getCard(`${EDUCATION}policies/other`, AUTH.teacher())).status,
        404,
        'nor a policy card',
      );
      assert.false(
        await served(`${EDUCATION}realm.json`),
        'nor the config card’s stored bytes',
      );
      assert.false(
        await served(`${EDUCATION}ignored/Post/4.json`),
        'nor the bytes at an ignored path',
      );
      assertNotPermitted(
        assert,
        await postCard('ignored/', AUTH.reader(), 'Into an ignored directory'),
        'nor a create into an ignored directory',
      );
      assertNotPermitted(
        assert,
        await postCard(
          'quarantine/',
          AUTH.reader(),
          'Into an ignored type directory',
        ),
        'nor a create whose card is stored in a directory the realm ignores, under one it doesn’t',
      );
      assertNotPermitted(
        assert,
        await operations(
          AUTH.reader(),
          invoke('create', {
            'boxel:creationPath': 'realm',
            data: submissionDocument('Over the config card'),
          }),
        ),
        'nor a create whose creation path is the config card',
      );
    });
  });

  module('search', function () {
    test('a path-scoped query grant finds only the cards under its paths', async function (assert) {
      let found = await searchIds(AUTH.teacher(), {
        filter: { 'item.on': POST },
      });
      assert.deepEqual(found, [IN_BLOG, WITH_SPACE].sort());

      let all = await searchIds(AUTH.reader(), { filter: { 'item.on': POST } });
      assert.true(
        [IN_BLOG, IN_BLOG_OLD, BLOG_JSON, IN_DRAFTS, WITH_SPACE].every((id) =>
          all.includes(id),
        ),
        'a caller the realm lets read finds every post, unscoped',
      );
    });

    test('explain’s answer for a search shows the path condition, and runs to the same cards', async function (assert) {
      let filter = { 'item.on': POST };
      let explained = await explanation({
        actor: TEACHER,
        target: EDUCATION,
        operation: 'query',
        search: { filter },
      });
      assert.strictEqual(explained.reason, 'granted');
      assert.deepEqual(explained.rules[0].grants[0].paths, [
        'blog/',
        'with%20space/',
      ]);
      assert.true(
        JSON.stringify(explained.search?.fragment).includes(
          JSON.stringify({ paths: ['blog/', 'with%20space/'] }),
        ),
        `the fragment carries the paths: ${JSON.stringify(explained.search?.fragment)}`,
      );
      assert.deepEqual(
        await searchIds(AUTH.reader(), {
          filter: { every: [filter, explained.search?.fragment] },
        }),
        await searchIds(AUTH.teacher(), { filter }),
        'the explained fragment runs to exactly the teacher’s results',
      );
    });

    test('a search may name paths itself', async function (assert) {
      assert.deepEqual(
        await searchIds(AUTH.reader(), {
          filter: { every: [{ 'item.on': POST }, { paths: ['blog/'] }] },
        }),
        [IN_BLOG],
        'blog/ and nothing beside it',
      );
      assert.deepEqual(
        await searchIds(AUTH.reader(), {
          filter: {
            every: [{ 'item.on': POST }, { paths: ['blog.json'] }],
          },
        }),
        [BLOG_JSON],
        'one file',
      );
      let response = await request
        .post(`${path(EDUCATION)}_search`)
        .set('Accept', SupportedMimeType.CardJson)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Authorization', AUTH.reader())
        .send({ filter: { paths: ['../secret/'] } });
      assert.strictEqual(
        response.status,
        400,
        'a prefix the specifier refuses',
      );
    });
  });

  module('explain', function () {
    test('a grant whose paths miss the target is reported with its paths', async function (assert) {
      let explained = await explanation({
        actor: TEACHER,
        target: IN_DRAFTS,
        operation: 'update',
      });
      assert.strictEqual(explained.decision, 'denied');
      assert.strictEqual(explained.reason, 'outside-paths');
      let grants = explained.rules.flatMap((rule) => rule.grants);
      assert.deepEqual(
        grants.map(({ path, paths, outcome }) => ({ path, paths, outcome })),
        [
          {
            path: 'rules[0].grants[1]',
            paths: ['blog/'],
            outcome: 'outside-paths',
          },
        ],
      );

      let inside = await explanation({
        actor: TEACHER,
        target: IN_BLOG,
        operation: 'update',
      });
      assert.strictEqual(inside.decision, 'allowed');
      assert.strictEqual(inside.reason, 'granted');
    });

    // A type at a path where nothing is stored yet (spec §4.7).
    test('a create of a type is answered where its card would land, inside and outside the grant’s paths', async function (assert) {
      let inside = await explanation({
        actor: READER,
        target: EDUCATION,
        operation: 'create',
        unstored: { type: POST, directory: 'blog/' },
      });
      assert.strictEqual(inside.decision, 'allowed');
      assert.strictEqual(inside.reason, 'granted');
      assert.deepEqual(inside.placement, {
        from: 'directory',
        path: 'blog/Post/',
        kind: 'directory',
      });

      let outside = await explanation({
        actor: READER,
        target: EDUCATION,
        operation: 'create',
        unstored: { type: POST, directory: 'drafts/' },
      });
      assert.strictEqual(outside.decision, 'denied');
      assert.strictEqual(outside.reason, 'outside-paths');
      assert.strictEqual(outside.placement?.path, 'drafts/Post/');

      let byDefault = await explanation({
        actor: READER,
        target: EDUCATION,
        operation: 'create',
        unstored: { type: POST },
      });
      assert.deepEqual(
        [byDefault.decision, byDefault.placement],
        ['denied', { from: 'default', path: 'Post/', kind: 'directory' }],
        'with no directory, at the default path, outside `blog/`',
      );
    });

    test('a declared create is answered in the directory the realm resolves, and follows its setting', async function (assert) {
      await usePolicy([
        {
          targetType: SUBMISSION,
          paths: ['submissions/'],
          grants: [{ operation: 'submit' }],
        },
      ]);
      let ask = () =>
        explanation({
          actor: TEACHER,
          target: EDUCATION,
          operation: 'submit',
          unstored: { type: SUBMISSION },
        });
      let unset = await ask();
      assert.strictEqual(unset.decision, 'allowed');
      assert.deepEqual(unset.placement, {
        from: 'declared-directory',
        path: 'submissions/Submission/',
        kind: 'directory',
        setting: { name: 'submissionDirectory', set: false },
      });

      await useSettings({ submissionDirectory: 'inbox/' });
      let moved = await ask();
      assert.strictEqual(moved.decision, 'denied');
      assert.strictEqual(moved.reason, 'outside-paths');
      assert.deepEqual(moved.placement, {
        from: 'declared-directory',
        path: 'inbox/Submission/',
        kind: 'directory',
        setting: { name: 'submissionDirectory', set: true },
      });
    });

    test('an update at a path where nothing is stored reports a `where` that reads the card as depending on it', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          grants: [
            { operation: 'update', paths: ['news/'] },
            {
              operation: 'update',
              paths: ['blog/'],
              where: '.title == "Editable"',
            },
          ],
        },
      ]);
      let explained = await explanation({
        actor: TEACHER,
        target: EDUCATION,
        operation: 'update',
        unstored: { type: POST, path: 'blog/Post/99.json' },
      });
      assert.strictEqual(explained.decision, 'depends-on-card');
      assert.strictEqual(explained.target, `${EDUCATION}blog/Post/99.json`);
      assert.deepEqual(
        explained.rules
          .flatMap((rule) => rule.grants)
          .map(({ path, outcome }) => [path, outcome]),
        [
          ['rules[0].grants[0]', 'outside-paths'],
          ['rules[0].grants[1]', 'depends-on-card'],
        ],
      );

      let stored = await explanation({
        actor: TEACHER,
        target: EDUCATION,
        operation: 'update',
        unstored: { type: POST, path: 'blog/Post/1.json' },
      });
      assert.strictEqual(
        stored.decision,
        'denied',
        'a path where a card is stored is answered as that card is',
      );
      assert.strictEqual(stored.target, IN_BLOG);
    });

    test('a path outside the target’s realm is an invalid question', async function (assert) {
      for (let outside of [
        '../org/policies/education.json',
        `${ORG}policies/education.json`,
      ]) {
        await assert.rejects(
          explanation({
            actor: TEACHER,
            target: EDUCATION,
            operation: 'update',
            unstored: { type: POST, path: outside },
          }),
          /explain answered 400/,
          outside,
        );
      }
    });

    test('a create at a creation path where something is stored is refused', async function (assert) {
      let explained = await explanation({
        actor: READER,
        target: EDUCATION,
        operation: 'create',
        unstored: { type: POST, creationPath: 'blog/Post/1' },
      });
      assert.strictEqual(explained.decision, 'denied');
      assert.strictEqual(explained.refusal?.status, 409);
      assert.deepEqual(explained.placement, {
        from: 'creation-path',
        path: 'blog/Post/1.json',
        kind: 'file',
      });
    });

    test('an asker who can’t read the target’s realm is refused as for a missing target', async function (assert) {
      let ask = (data: Record<string, unknown>) =>
        request
          .post(`${path(ORG)}_operations`)
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', SupportedMimeType.BoxelOperations)
          .set('Content-Type', SupportedMimeType.BoxelOperations)
          .set('Authorization', bearer(org, ORG_ADMIN, ['read', 'write']))
          .send(
            JSON.stringify({
              'boxel:operations': [
                invoke('explain', { href: POLICY_CARD, data }),
              ],
            }),
          );
      let unstored = await ask({
        actor: TEACHER,
        target: EDUCATION,
        operation: 'create',
        unstored: { type: POST, directory: 'blog/' },
      });
      let missing = await ask({
        actor: TEACHER,
        target: `${EDUCATION}nowhere/Post/1`,
        operation: 'update',
      });
      assert.deepEqual(
        [unstored.status, errorCode(unstored)],
        [missing.status, errorCode(missing)],
      );
    });
  });

  module('compile', function () {
    test('an invalid prefix leaves the whole grant out, with an issue for each bad prefix', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          grants: [
            { operation: 'read', paths: ['blog/', '../secret/', 'a*'] },
            { operation: 'update', paths: ['blog/'] },
          ],
        },
      ]);
      let policy = await compiled();
      assert.deepEqual(
        policy.rules[0].grants.map(({ operation }) => operation),
        ['update'],
        'the read grant is left out, not narrowed to blog/',
      );
      assert.deepEqual(
        policy.issues
          .filter(({ code }) => code === 'invalid-paths')
          .map(({ path, severity }) => ({ path, severity })),
        [
          { path: 'rules[0].grants[0].paths[1]', severity: 'inactive' },
          { path: 'rules[0].grants[0].paths[2]', severity: 'inactive' },
        ],
      );
      assert.strictEqual(
        (await getCard(IN_BLOG, AUTH.teacher())).status,
        404,
        'the grant admits nothing, even under blog/',
      );
    });

    test('a path-scoped read on a type that links to itself records that its links reach past its paths', async function (assert) {
      // The grants whose links reach posts through `related`.
      let reachIssues = (policy: CompiledRealmPolicy) =>
        policy.issues
          .filter(
            ({ code, message }) =>
              code === 'grant-reaches-ungranted-type' &&
              /linked through `related`/.test(message),
          )
          .map(({ path }) => path);

      await usePolicy([
        { targetType: POST, grants: [{ operation: 'read', paths: ['blog/'] }] },
      ]);
      assert.deepEqual(reachIssues(await compiled()), ['rules[0].grants[0]']);

      await usePolicy([{ targetType: POST, grants: [{ operation: 'read' }] }]);
      assert.deepEqual(
        reachIssues(await compiled()),
        [],
        'a read with no path limit covers its own type',
      );

      await usePolicy([
        { targetType: POST, grants: [{ operation: 'read', paths: ['/'] }] },
      ]);
      let policy = await compiled();
      assert.deepEqual(
        reachIssues(policy),
        [],
        'a read under `/` covers its own type, like one with no path limit',
      );
      assert.strictEqual(
        policy.rules[0].grants[0].paths,
        undefined,
        '`/` compiles to no path limit',
      );
    });
  });

  module('capabilities', function () {
    test('_capabilities answers for a card inside and outside a grant’s paths as the operation is decided', async function (assert) {
      let pairs = [
        { target: IN_BLOG, operation: 'read' },
        { target: IN_DRAFTS, operation: 'read' },
        { target: IN_BLOG_OLD, operation: 'read' },
      ];
      let response = await request
        .post(`${path(EDUCATION)}_capabilities`)
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .set('Authorization', AUTH.teacher())
        .send({ checks: pairs });
      assert.strictEqual(response.status, 200);
      let answers = (response.body as { checks: CapabilityAnswer[] }).checks;
      assert.deepEqual(
        answers.map(({ allowed }) => allowed),
        [true, false, false],
      );
      for (let [index, { target }] of pairs.entries()) {
        let read = await getCard(target, AUTH.teacher());
        assert.strictEqual(
          read.status === 200,
          answers[index].allowed,
          `${target}: the read agrees with the check`,
        );
      }
    });

    test('_capabilities refuses a pair outside every grant before anything about the target is read', async function (assert) {
      await usePolicy([
        {
          targetType: FILE_DEF,
          grants: [
            { operation: 'readSource', paths: ['notes/'] },
            { operation: 'update', paths: ['notes/'] },
          ],
        },
      ]);
      let check = (
        auth: string,
        pairs: { target: string; operation: string }[],
      ) =>
        request
          .post(`${path(EDUCATION)}_capabilities`)
          .set('Accept', SupportedMimeType.JSON)
          .set('Content-Type', SupportedMimeType.JSON)
          .set('Authorization', auth)
          .send({ checks: pairs });

      let before = education.__testOnlyPolicyTargetReads();
      let refused = await check(AUTH.teacher(), [
        { target: OTHER_FILE, operation: 'readSource' },
        { target: `${EDUCATION}styles/site.css`, operation: 'readSource' },
      ]);
      assert.strictEqual(refused.status, 200);
      assert.deepEqual(
        (refused.body as { checks: CapabilityAnswer[] }).checks.map(
          ({ allowed }) => allowed,
        ),
        [false, false],
        'a readSource outside notes/',
      );
      assert.strictEqual(
        education.__testOnlyPolicyTargetReads(),
        before,
        'no index row and no stored bytes were read',
      );

      // An update resolves against the target's index row before the gate
      // matches paths (ADR 038's remediation lists that read). For a caller
      // the ACL declined outright, and for a reader of the realm whose writes
      // the policy judges, that row is all that is read: the file stored at a
      // path no update grant covers is not opened.
      for (let [who, auth] of [
        ['a caller the ACL declined', AUTH.teacher()],
        ['a reader of the realm', AUTH.reader()],
      ]) {
        before = education.__testOnlyPolicyTargetReads();
        let update = await check(auth, [
          { target: `${EDUCATION}styles/site.css`, operation: 'update' },
        ]);
        assert.deepEqual(
          (update.body as { checks: CapabilityAnswer[] }).checks.map(
            ({ allowed }) => allowed,
          ),
          [false],
          `${who}: an update outside notes/`,
        );
        assert.strictEqual(
          education.__testOnlyPolicyTargetReads(),
          before + 1,
          `${who}: the index row resolution reads, and no stored bytes`,
        );
      }

      before = education.__testOnlyPolicyTargetReads();
      let admitted = await check(AUTH.teacher(), [
        { target: NOTE_FILE, operation: 'readSource' },
      ]);
      assert.deepEqual(
        (admitted.body as { checks: CapabilityAnswer[] }).checks.map(
          ({ allowed }) => allowed,
        ),
        [true],
        'a readSource under notes/',
      );
      assert.true(
        education.__testOnlyPolicyTargetReads() > before,
        'which reads the bytes it is typed from',
      );
    });

    test('_capabilities judges a create where it is aimed, as the create itself is judged', async function (assert) {
      let pairs = [
        { target: POST, operation: 'create', directory: 'blog/' },
        { target: POST, operation: 'create', directory: 'drafts/' },
        { target: POST, operation: 'create' },
      ];
      let response = await request
        .post(`${path(EDUCATION)}_capabilities`)
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .set('Authorization', AUTH.reader())
        .send({ checks: pairs });
      assert.strictEqual(response.status, 200, response.text);
      let answers = (response.body as { checks: CapabilityAnswer[] }).checks;
      assert.deepEqual(
        answers.map(({ allowed, directory }) => [directory, allowed]),
        [
          ['blog/', true],
          ['drafts/', false],
          [undefined, false],
        ],
        'inside the grant’s paths, outside them, and at the root, each echoing where it was aimed',
      );
      for (let [index, { directory }] of pairs.entries()) {
        let created = await postCard(directory ?? '', AUTH.reader(), 'Aimed');
        assert.strictEqual(
          created.status === 201,
          answers[index].allowed,
          `${directory ?? 'the root'}: the create agrees with the check`,
        );
      }
    });

    test('_capabilities tells a caller who can’t read the realm no create of theirs lands in a directory, granted or not', async function (assert) {
      let pairs = [
        { target: POST, operation: 'create', directory: 'blog/' },
        { target: POST, operation: 'create', directory: 'drafts/' },
      ];
      let response = await request
        .post(`${path(EDUCATION)}_capabilities`)
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .set('Authorization', AUTH.teacher())
        .send({ checks: pairs });
      assert.strictEqual(response.status, 200, response.text);
      let answers = (response.body as { checks: CapabilityAnswer[] }).checks;
      assert.deepEqual(
        answers.map(({ allowed, reason }) => [allowed, reason]),
        [
          [false, undefined],
          [false, undefined],
        ],
        'inside the grant’s paths and outside them answer alike',
      );
      let created = await postCard('blog/', AUTH.teacher(), 'Aimed');
      assert.notStrictEqual(
        created.status,
        201,
        'the create agrees with the check',
      );
    });

    test('_capabilities refuses a pair that aims a stored card, or names two places', async function (assert) {
      for (let check of [
        { target: IN_BLOG, operation: 'update', directory: 'blog/' },
        {
          target: POST,
          operation: 'create',
          directory: 'blog/',
          creationPath: 'blog/a-post',
        },
      ]) {
        let response = await request
          .post(`${path(EDUCATION)}_capabilities`)
          .set('Accept', SupportedMimeType.JSON)
          .set('Content-Type', SupportedMimeType.JSON)
          .set('Authorization', AUTH.reader())
          .send({ checks: [check] });
        assert.strictEqual(response.status, 400, response.text);
      }
    });

    test('_capabilities lists the paths a caller who may read the realm is granted, and nothing to anyone else', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          grants: [
            { operation: 'update', paths: ['blog/'] },
            // Depends on the card, so it is in no list.
            {
              operation: 'update',
              paths: ['drafts/'],
              where: '.title == "A draft"',
            },
            { operation: 'create' },
          ],
        },
      ]);
      let questions = ['update', 'create', 'delete', 'read'].map(
        (operation) => ({ type: POST, operation }),
      );
      let ask = (auth: string) =>
        request
          .post(`${path(EDUCATION)}_capabilities`)
          .set('Accept', SupportedMimeType.JSON)
          .set('Content-Type', SupportedMimeType.JSON)
          .set('Authorization', auth)
          .send({ grantedPaths: questions });
      let listed = (response: Response) =>
        (
          response.body as {
            grantedPaths?: { operation: string; paths: unknown }[];
          }
        ).grantedPaths?.map(({ operation, paths }) => [operation, paths]);

      let reader = await ask(AUTH.reader());
      assert.strictEqual(reader.status, 200);
      assert.deepEqual(
        listed(reader),
        [
          ['update', ['blog/']],
          ['create', 'every'],
          ['delete', 'none'],
          // The realm's permissions let them read, so the policy isn't asked.
          ['read', 'every'],
        ],
        'a reader is told what the policy grants their writes',
      );
      let drafts = await patchCard(IN_DRAFTS, AUTH.reader(), 'Still a draft');
      assert.strictEqual(
        drafts.status,
        200,
        'and a grant that depends on the card, left out of the list, still admits the card it holds for',
      );

      let teacher = await ask(AUTH.teacher());
      assert.strictEqual(teacher.status, 200);
      assert.strictEqual(
        listed(teacher),
        undefined,
        'a caller who may not read the realm is told no paths at all',
      );

      let admin = await ask(AUTH.admin());
      assert.deepEqual(
        listed(admin)?.map(([, paths]) => paths),
        ['every', 'every', 'every', 'every'],
        'a writer’s permissions reach every path',
      );
    });
  });

  // A rule's `paths` limit every grant in it, and a target has to be under
  // both its rule's paths and its grant's (ADR 038 §1.1).
  module('rule paths', function () {
    test('a rule’s paths limit a grant that has none of its own', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [{ operation: 'update' }],
        },
      ]);
      let inside = await patchCard(IN_BLOG, AUTH.reader(), 'Edited');
      assert.strictEqual(inside.status, 200, 'under blog/');
      assertNotPermitted(
        assert,
        await patchCard(IN_DRAFTS, AUTH.reader(), 'Edited'),
        'under drafts/',
      );
      assert.strictEqual(await titleOf(IN_DRAFTS), 'A draft');

      let before = education.__testOnlyPolicyTargetReads();
      let refused = await patchCard(IN_DRAFTS, AUTH.teacher(), 'Edited');
      assert.strictEqual(
        refused.status,
        404,
        'refused as a card that is not there, to a caller who may not read the realm',
      );
      assert.strictEqual(
        education.__testOnlyPolicyTargetReads(),
        before,
        'before anything about the target is read',
      );
    });

    test('a target inside the grant’s paths but outside the rule’s is refused, and the reverse', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [{ operation: 'update', paths: ['blog/', 'drafts/'] }],
        },
      ]);
      assertNotPermitted(
        assert,
        await patchCard(IN_DRAFTS, AUTH.reader(), 'Edited'),
        'under the grant’s drafts/, outside the rule’s blog/',
      );
      assert.strictEqual(
        (await patchCard(IN_BLOG, AUTH.reader(), 'Edited')).status,
        200,
        'under blog/, which both cover',
      );

      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/', 'drafts/'],
          grants: [{ operation: 'update', paths: ['drafts/'] }],
        },
      ]);
      assertNotPermitted(
        assert,
        await patchCard(IN_BLOG, AUTH.reader(), 'Edited again'),
        'under the rule’s blog/, outside the grant’s drafts/',
      );
      assert.strictEqual(await titleOf(IN_BLOG), 'Edited');
      assert.strictEqual(
        (await patchCard(IN_DRAFTS, AUTH.reader(), 'Edited')).status,
        200,
        'under drafts/, which both cover',
      );

      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [{ operation: 'update', paths: ['/'] }],
        },
      ]);
      assertNotPermitted(
        assert,
        await patchCard(IN_DRAFTS, AUTH.reader(), 'Edited again'),
        'a grant on / doesn’t reach past its rule’s blog/',
      );
    });

    test('a create is judged against the rule’s paths where its card will be stored', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [{ operation: 'create' }],
        },
      ]);
      let inside = await postCard('blog/', AUTH.reader(), 'New post');
      assert.strictEqual(inside.status, 201, 'a POST to blog/');
      let id = (inside.body as { data: { id: string } }).data.id;
      assert.true(
        id.startsWith(`${EDUCATION}blog/Post/`),
        `stored under blog/: ${id}`,
      );
      assertNotPermitted(
        assert,
        await postCard('', AUTH.reader(), 'New post at the root'),
        'a POST to the root, which stores the card at Post/',
      );
      assert.strictEqual(
        (
          await operations(
            AUTH.teacher(),
            invoke('create', { data: postDocument('From outside') }),
          )
        ).status,
        404,
        'a caller who may not read the realm creates at the root, outside blog/',
      );

      await usePolicy([
        {
          targetType: POST,
          paths: ['Post/'],
          grants: [{ operation: 'create' }],
        },
      ]);
      assert.strictEqual(
        (
          await operations(
            AUTH.teacher(),
            invoke('create', { data: postDocument('From outside') }),
          )
        ).status,
        200,
        'a rule on Post/ admits that create',
      );
    });

    test('a search is narrowed by the rule’s paths and its grant’s together, and explain shows both', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/', 'drafts/'],
          grants: [{ operation: 'query', paths: ['blog/', 'with%20space/'] }],
        },
      ]);
      let filter = { 'item.on': POST };
      assert.deepEqual(
        await searchIds(AUTH.teacher(), { filter }),
        [IN_BLOG],
        'only the posts under both: not drafts/, nor with space/',
      );

      let explained = await explanation({
        actor: TEACHER,
        target: EDUCATION,
        operation: 'query',
        search: { filter },
      });
      assert.strictEqual(explained.reason, 'granted');
      assert.deepEqual(explained.rules[0].paths, ['blog/', 'drafts/']);
      assert.deepEqual(explained.rules[0].grants[0].paths, [
        'blog/',
        'with%20space/',
      ]);
      let fragment = JSON.stringify(explained.search?.fragment);
      assert.true(
        fragment.includes(JSON.stringify({ paths: ['blog/', 'drafts/'] })),
        `the fragment carries the rule’s path condition: ${fragment}`,
      );
      assert.true(
        fragment.includes(
          JSON.stringify({ paths: ['blog/', 'with%20space/'] }),
        ),
        `and the grant’s: ${fragment}`,
      );
      assert.deepEqual(
        await searchIds(AUTH.reader(), {
          filter: { every: [filter, explained.search?.fragment] },
        }),
        [IN_BLOG],
        'the explained fragment runs to exactly the teacher’s results',
      );
    });

    test('explain shows a rule’s paths, and a grant they set aside', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['drafts/'],
          grants: [{ operation: 'update' }],
        },
      ]);
      let outside = await explanation({
        actor: TEACHER,
        target: IN_BLOG,
        operation: 'update',
      });
      assert.strictEqual(outside.decision, 'denied');
      assert.strictEqual(outside.reason, 'outside-paths');
      assert.deepEqual(
        outside.rules.map(({ path, paths }) => ({ path, paths })),
        [{ path: 'rules[0]', paths: ['drafts/'] }],
      );
      assert.deepEqual(
        outside.rules[0].grants.map(({ path, outcome }) => ({ path, outcome })),
        [{ path: 'rules[0].grants[0]', outcome: 'outside-paths' }],
      );

      let inside = await explanation({
        actor: TEACHER,
        target: IN_DRAFTS,
        operation: 'update',
      });
      assert.strictEqual(inside.decision, 'allowed');
      assert.strictEqual(inside.reason, 'granted');
    });

    test('an invalid prefix in a rule’s paths leaves the whole rule out, with an issue', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/', '../secret/'],
          grants: [{ operation: 'read' }, { operation: 'update' }],
        },
        {
          targetType: FILE_DEF,
          grants: [{ operation: 'readSource', paths: ['notes/'] }],
        },
      ]);
      let policy = await compiled();
      assert.deepEqual(
        policy.rules.map(({ path }) => path),
        ['rules[1]'],
        'the rule is left out, not narrowed to blog/',
      );
      assert.deepEqual(
        policy.issues
          .filter(({ code }) => code === 'invalid-paths')
          .map(({ path, severity }) => ({ path, severity })),
        [{ path: 'rules[0].paths[1]', severity: 'inactive' }],
      );
      let reported = (await validation()).issues.filter(
        ({ code }) => code === 'invalid-paths',
      );
      assert.deepEqual(
        reported.map(({ rule }) => rule),
        [0],
        'the policy’s issues name the rule',
      );
      assert.strictEqual(reported[0].grant, undefined, 'and no grant in it');
      assert.strictEqual(
        (await getCard(IN_BLOG, AUTH.teacher())).status,
        404,
        'its grants admit nothing, even under blog/',
      );
    });

    test('a grant whose paths share none with its rule’s is reported, and kept admitting nothing', async function (assert) {
      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [
            { operation: 'update', paths: ['news/'] },
            { operation: 'read', paths: ['blog/drafts/'] },
            { operation: 'delete', paths: ['/'] },
            { operation: 'create' },
          ],
        },
      ]);
      let policy = await compiled();
      assert.deepEqual(
        policy.issues
          .filter(({ code }) => code === 'grant-paths-outside-rule')
          .map(({ path, severity }) => ({ path, severity })),
        [{ path: 'rules[0].grants[0].paths', severity: 'inactive' }],
        'only the grant on news/: not blog/drafts/, / or no paths',
      );
      assert.deepEqual(
        policy.rules[0].grants.map(({ operation }) => operation),
        ['update', 'read', 'delete', 'create'],
        'every grant is kept',
      );
      assert.deepEqual(
        (await validation()).rules[0].grants.flatMap(
          ({ path, admitsNothing }) =>
            admitsNothing ? [{ path, admitsNothing }] : [],
        ),
        [{ path: 'rules[0].grants[0]', admitsNothing: 'outside-rule-paths' }],
        'the policy reports that it admits nothing',
      );
      assertNotPermitted(
        assert,
        await patchCard(IN_BLOG, AUTH.reader(), 'Edited'),
        'it admits nothing under blog/, which its own paths leave out',
      );
      assertNotPermitted(
        assert,
        await patchCard(IN_NEWS, AUTH.reader(), 'Edited'),
        'nor under news/, which its rule’s paths leave out',
      );
    });

    test('a read limited only by its rule’s paths records that its links reach past them', async function (assert) {
      let reachIssues = (policy: CompiledRealmPolicy) =>
        policy.issues
          .filter(
            ({ code, message }) =>
              code === 'grant-reaches-ungranted-type' &&
              /linked through `related`/.test(message),
          )
          .map(({ path }) => path);

      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [{ operation: 'read' }],
        },
      ]);
      assert.deepEqual(reachIssues(await compiled()), ['rules[0].grants[0]']);

      await usePolicy([
        {
          targetType: POST,
          paths: ['blog/'],
          grants: [{ operation: 'read', paths: ['news/'] }],
        },
      ]);
      assert.deepEqual(
        reachIssues(await compiled()),
        [],
        'a read whose paths share none with its rule’s hands over no card, so nothing it links to',
      );

      await usePolicy([
        { targetType: POST, paths: ['/'], grants: [{ operation: 'read' }] },
      ]);
      let policy = await compiled();
      assert.deepEqual(
        reachIssues(policy),
        [],
        'a rule on `/` covers its own type, like one with no path limit',
      );
      assert.strictEqual(
        policy.rules[0].paths,
        undefined,
        '`/` compiles to no path limit',
      );
    });
  });
});

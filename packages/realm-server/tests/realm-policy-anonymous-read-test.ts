import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { Test, SuperTest, Response } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  archiveRealm,
  parseAddressRanges,
  rri,
  SupportedMimeType,
  unarchiveRealm,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
} from '@cardstack/runtime-common';
import { CLIENT_IP_HEADER } from '@cardstack/runtime-common/anonymous-access';
import { isRefused } from '@cardstack/runtime-common/realm';
import { grantExpressionPreparations } from '@cardstack/runtime-common/card-operations/grant-expressions';
import {
  setAnonymousRequestSink,
  type AnonymousRequestEvent,
} from '@cardstack/runtime-common/card-operations/telemetry';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  clearOfRateLimitWindowEdge,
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

// A newsroom realm nobody may read without signing in, governed by a policy
// card in an Org realm. Its policy opens published articles to callers who
// aren't signed in, and the stored bytes of the published ones too, each grant
// blocking and limiting such callers by what the newsroom's own `realm.json`
// config says. A Library realm's policy opens nothing to such callers.
const NEWSROOM = 'http://127.0.0.1:4444/newsroom/';
const LIBRARY = 'http://127.0.0.1:4444/library/';
const ORG = 'http://127.0.0.1:4444/org/';
const NEWSROOM_POLICY = `${ORG}policies/newsroom`;
const TS_FILE_DEF = {
  module: rri('@cardstack/base/ts-file-def'),
  name: 'TsFileDef',
};
const LIBRARY_POLICY = `${ORG}policies/library`;
const EDITOR = '@editor:localhost';
const READER = '@reader:localhost';
const ORG_ADMIN = '@org-admin:localhost';

// Callers' addresses come from the ranges reserved for documentation.
const VISITOR = '192.0.2.10';
const OTHER_VISITOR = '192.0.2.11';
const BLOCKED_RANGE = '198.51.100.0/24';
const BLOCKED_VISITOR = '198.51.100.7';
const OUR_SERVICES = '203.0.113.5';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const ARTICLE_MODULE = `
  import { contains, containsMany, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Article extends CardDef {
    @field headline = contains(StringField);
    @field status = contains(StringField);
    @field authorIds = containsMany(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1 class="headline"><@fields.headline /></h1>
        <style scoped>
          .headline { margin: 0; }
        </style>
      </template>
    };
  }
`;

const ARTICLE = { module: `${NEWSROOM}article`, name: 'Article' };
const BOOK = { module: `${LIBRARY}article`, name: 'Article' };

function article(headline: string, status: string, authorIds: string[] = []) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { headline, status, authorIds },
      meta: { adoptsFrom: { module: '../article', name: 'Article' } },
    },
  });
}

function policyCard(
  targetType: { module: string; name: string },
  grants: Record<string, unknown>[],
) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { rules: [{ targetType, grants }] },
      meta: { adoptsFrom: REALM_POLICY },
    },
  });
}

// What a grant that opens published articles to callers who aren't signed in
// says, with its blocklist and rate limit read from the newsroom's config.
const PUBLISHED_TO_ANONYMOUS = {
  where: 'actor() == "anonymous" and .status == "published"',
  blocklist: 'realmConfig("blockedIps")',
  rateLimitRequests: 'realmConfig("anonymousRequests")',
  rateLimitWindowSeconds: 'realmConfig("anonymousWindowSeconds")',
};

const NEWSROOM_GRANTS = [
  { operation: 'read', ...PUBLISHED_TO_ANONYMOUS },
  // Reads the caller without naming the one who isn't signed in, so it never
  // admits such a caller, even to an article they would otherwise be named on.
  { operation: 'read', where: '.authorIds | any(. == actor())' },
  { operation: 'readSource', ...PUBLISHED_TO_ANONYMOUS },
  // Opts a write in to such callers as an acting user the newsroom's config
  // doesn't name, so it never admits one.
  {
    operation: 'update',
    where: 'actor() == "anonymous" and .status == "published"',
    actingUser: 'realmConfig("submitter")',
  },
];
// Where those grants are in the policy card, as a record names them.
const READ_GRANT = 'rules[0].grants[0]';
const READ_SOURCE_GRANT = 'rules[0].grants[2]';

// The newsroom's config as the fixture writes it: a blocklist that blocks
// nobody, and no rate limit, so each grant counts against the platform's.
const NEWSROOM_CONFIG: Record<string, unknown> = { blockedIps: '' };

const PUBLISHED = `${NEWSROOM}articles/published`;
const DRAFT = `${NEWSROOM}articles/draft`;
const MISSING = `${NEWSROOM}articles/nowhere`;

module(basename(import.meta.filename), function (hooks) {
  let newsroom: Realm;
  let library: Realm;
  let org: Realm;
  let request: SuperTest<Test>;
  let server: Server;
  let db: PgAdapter;
  let records: AnonymousRequestEvent[];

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
      clientAddress: {
        trustedProxyHops: 1,
        infraAddresses: parseAddressRanges([OUR_SERVICES]).ranges,
      },
      realms: [
        {
          realmURL: new URL(NEWSROOM),
          fileSystem: {
            'realm.json': realmConfigCardJSON({
              name: 'Newsroom',
              policy: NEWSROOM_POLICY,
              config: NEWSROOM_CONFIG,
            }),
            'article.gts': ARTICLE_MODULE,
            'articles/published.json': article('Polls open', 'published'),
            'articles/draft.json': article('Polls close', 'draft', [EDITOR]),
          },
          // The org admin reads the realms the org's policies govern, which
          // is what lets them ask a policy what it decides there.
          permissions: {
            [EDITOR]: ['read', 'write', 'realm-owner'],
            [READER]: ['read'],
            [ORG_ADMIN]: ['read'],
          },
        },
        {
          realmURL: new URL(LIBRARY),
          fileSystem: {
            'realm.json': realmConfigCardJSON({
              name: 'Library',
              policy: LIBRARY_POLICY,
            }),
            'article.gts': ARTICLE_MODULE,
            'articles/published.json': article('Shelved', 'published'),
          },
          permissions: {
            [EDITOR]: ['read', 'write', 'realm-owner'],
            [ORG_ADMIN]: ['read'],
          },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/newsroom.json': policyCard(ARTICLE, NEWSROOM_GRANTS),
            // Grants only signed-in callers.
            'policies/library.json': policyCard(BOOK, [{ operation: 'read' }]),
          },
          permissions: { [ORG_ADMIN]: ['read', 'write', 'realm-owner'] },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
    });
    server = result.testRealmHttpServer;
    request = supertest(server);
    newsroom = result.realms.find((realm) => realm.url === NEWSROOM)!;
    library = result.realms.find((realm) => realm.url === LIBRARY)!;
    org = result.realms.find((realm) => realm.url === ORG)!;
  }

  async function stop() {
    for (let realm of [newsroom, library, org]) {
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
      db = dbAdapter;
      await start({ dbAdapter, publisher, runner });
      records = [];
      setAnonymousRequestSink((record) => records.push(record));
    },
    afterEach: async () => {
      setAnonymousRequestSink(undefined);
      await stop();
    },
  });

  // `from` is the caller's address, or null for a request whose address the
  // server can't work out.
  function readCard(
    url: string,
    from: string | null = VISITOR,
    accept: string = SupportedMimeType.CardJson,
  ) {
    let req = request.get(new URL(url).pathname).set('Accept', accept);
    return from === null ? req : req.set('X-Forwarded-For', from);
  }

  // The records of this test's own requests for articles. The realm's own
  // renders also reach it without credentials while it indexes, and are
  // recorded as any such request is.
  function articleRecords() {
    return records.filter((record) => record.route.includes('/articles/'));
  }

  function readSource(url: string, from: string = VISITOR) {
    return readCard(`${url}.json`, from, SupportedMimeType.CardSource);
  }

  // Sets what the newsroom's grants read from its config, over the fixture's.
  async function setNewsroomConfig(config: Record<string, unknown>) {
    await newsroom.write(
      'realm.json',
      realmConfigCardJSON({
        name: 'Newsroom',
        policy: NEWSROOM_POLICY,
        config: { ...NEWSROOM_CONFIG, ...config },
      }),
    );
    await newsroom.indexing();
    await clearOfRateLimitWindowEdge({
      windowSeconds: config.anonymousWindowSeconds as number | undefined,
    });
  }

  // The newsroom config that limits each grant to `requests` per window.
  function limitOf(requests: number, windowSeconds = 600) {
    return {
      anonymousRequests: requests,
      anonymousWindowSeconds: windowSeconds,
    };
  }

  function unauthenticated(response: Response, label: string, assert: Assert) {
    assert.strictEqual(response.status, 401, `${label}: 401`);
    assert.strictEqual(
      response.body?.errors?.[0]?.code,
      'actor-required',
      `${label}: told to authenticate`,
    );
  }

  test('a published article is read by a caller who is not signed in, in a realm nobody may read without signing in', async function (assert) {
    let response = await readCard(PUBLISHED);
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(
      response.body.data.attributes.headline,
      'Polls open',
      'the article is served',
    );
    let source = await readSource(PUBLISHED);
    assert.strictEqual(source.status, 200, 'and its stored bytes');
    assert.true(source.text.includes('Polls open'));
  });

  test('a draft, a missing article, and an article in a realm that opens nothing get the same 401', async function (assert) {
    let draft = await readCard(DRAFT);
    let missing = await readCard(MISSING);
    let library = await readCard(`${LIBRARY}articles/published`);
    let draftSource = await readSource(DRAFT);
    let missingSource = await readSource(MISSING);
    for (let [label, response] of [
      ['a draft', draft],
      ['a missing article', missing],
      ['a realm that opens nothing', library],
      ["a draft's bytes", draftSource],
      ["a missing article's bytes", missingSource],
    ] as const) {
      unauthenticated(response, label, assert);
    }
    assert.strictEqual(draft.text, missing.text, 'byte-identical bodies');
    assert.strictEqual(draft.text, library.text);
    assert.strictEqual(draftSource.text, missingSource.text);
  });

  // An automation card's view, its editor and the realm config ask these
  // routes while they render, and the host takes a 401 as an auth failure of
  // whatever else it is loading. So where the policy opens `read` to a caller
  // who isn't signed in, the routes tell them they aren't a direct writer.
  test("the automation routes tell a caller who isn't signed in that they aren't a direct writer where the policy opens read to them, and ask them to authenticate where it doesn't", async function (assert) {
    let ask = (realmURL: string, path: string) =>
      request
        .get(`${new URL(realmURL).pathname}${path}`)
        .set('Accept', SupportedMimeType.JSON)
        .set('X-Forwarded-For', VISITOR);
    let automation = encodeURIComponent(`${NEWSROOM}automations/nightly`);
    let paths = [
      `_automation-status?automation=${automation}`,
      '_automation-status',
      `_automation-runs?automation=${automation}`,
      '_automations',
      '_automations-reading',
      '_automation-webhooks',
    ];
    for (let path of paths) {
      let response = await ask(NEWSROOM, path);
      assert.deepEqual(
        [response.status, response.body.meta],
        [200, { directWriter: false }],
        `newsroom ${path}: not a direct writer`,
      );
    }
    for (let path of paths) {
      unauthenticated(await ask(LIBRARY, path), `library ${path}`, assert);
    }
  });

  test("a grant that reads the caller admits nobody who isn't signed in, and is not a fault", async function (assert) {
    let before = newsroom.__testOnlyPolicyGateStats().predicateEvaluations;
    let response = await readCard(DRAFT);
    unauthenticated(response, 'a draft its author is named on', assert);
    let after = newsroom.__testOnlyPolicyGateStats().predicateEvaluations;
    assert.strictEqual(
      after - before,
      1,
      'only the grant that reads the card was evaluated',
    );
  });

  test('a realm whose policy opens nothing answers as it always has, loading nothing', async function (assert) {
    let before = library.__testOnlyPolicyGateStats();
    let response = await readCard(`${LIBRARY}articles/published`);
    unauthenticated(response, 'library', assert);
    let after = library.__testOnlyPolicyGateStats();
    assert.strictEqual(after.policyLoads, before.policyLoads, 'no policy load');
    assert.strictEqual(
      after.predicateEvaluations,
      before.predicateEvaluations,
      'no predicate',
    );
    assert.deepEqual(articleRecords(), [], 'and records nothing');
  });

  test('signed-in callers read as they always have', async function (assert) {
    let response = await request
      .get(new URL(DRAFT).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('X-Forwarded-For', VISITOR)
      .set('Authorization', `Bearer ${createJWT(newsroom, READER, ['read'])}`);
    assert.strictEqual(response.status, 200, 'a reader reads the draft');
    assert.deepEqual(articleRecords(), [], 'and is no anonymous caller');
  });

  test("an address that uses up a grant's limit gets 429 until the window turns, and nobody else is affected", async function (assert) {
    await setNewsroomConfig(limitOf(2));
    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    let over = await readCard(PUBLISHED);
    assert.strictEqual(over.status, 429, 'the third read is refused');
    assert.strictEqual(over.body.errors[0].code, 'rate-limited');
    let retryAfter = Number(over.headers['retry-after']);
    assert.true(retryAfter >= 1, `Retry-After says when: ${retryAfter}`);
    assert.true(retryAfter <= 600, 'no later than the window turns');
    assert.strictEqual(
      over.body.errors[0].meta.retryAfterSeconds,
      retryAfter,
      'and the body says the same',
    );

    assert.strictEqual(
      (await readCard(PUBLISHED, OTHER_VISITOR)).status,
      200,
      'another address has its own budget',
    );
    let reader = await request
      .get(new URL(PUBLISHED).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('X-Forwarded-For', VISITOR)
      .set('Authorization', `Bearer ${createJWT(newsroom, READER, ['read'])}`);
    assert.strictEqual(
      reader.status,
      200,
      'a signed-in caller is never limited',
    );

    let limited = articleRecords().filter((r) => r.outcome === 'rate-limited');
    assert.strictEqual(limited.length, 1, 'the refusal is recorded');
    assert.deepEqual(
      {
        clientIP: limited[0].clientIP,
        grant: limited[0].grant,
        limit: limited[0].limit,
        operation: limited[0].operation,
      },
      {
        clientIP: VISITOR,
        grant: READ_GRANT,
        limit: {
          requests: 2,
          windowSeconds: 600,
          requestsFrom: 'grant',
          windowSecondsFrom: 'grant',
        },
        operation: 'read',
      },
    );
  });

  test("a grant's blocklist and limit are prepared once and settled for every request", async function (assert) {
    await setNewsroomConfig(limitOf(50));
    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    let before = grantExpressionPreparations();
    for (let i = 0; i < 3; i++) {
      assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    }
    assert.strictEqual(
      grantExpressionPreparations() - before,
      0,
      'the later reads prepare nothing',
    );
    assert.deepEqual(
      articleRecords().map((r) => ({
        outcome: r.outcome,
        limit: r.limit,
        count: r.count,
      })),
      [1, 2, 3, 4].map((count) => ({
        outcome: 'admitted' as const,
        limit: {
          requests: 50,
          windowSeconds: 600,
          requestsFrom: 'grant' as const,
          windowSecondsFrom: 'grant' as const,
        },
        count,
      })),
      "every read is counted against the grant's own limit",
    );
  });

  test('each grant counts the same address on its own, so one over its limit leaves the others alone', async function (assert) {
    await setNewsroomConfig(limitOf(1));
    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      429,
      'the read grant is used up',
    );
    assert.strictEqual(
      (await readSource(PUBLISHED)).status,
      200,
      'the grant that opens the source has its own budget',
    );
    assert.deepEqual(
      articleRecords().map((r) => ({ outcome: r.outcome, grant: r.grant })),
      [
        { outcome: 'admitted', grant: READ_GRANT },
        { outcome: 'rate-limited', grant: READ_GRANT },
        { outcome: 'admitted', grant: READ_SOURCE_GRANT },
      ],
    );
  });

  test('where two grants admit the same card, one over its limit leaves the other to admit it', async function (assert) {
    await setNewsroomConfig(limitOf(1));
    // Admits what the read grant does, with a budget of its own written out
    // on the grant.
    let alsoPublished = {
      operation: 'read',
      where: 'actor() == "anonymous" and .status == "published"',
      rateLimitRequests: '2',
      rateLimitWindowSeconds: '600',
    };
    await org.write(
      'policies/newsroom.json',
      policyCard(ARTICLE, [...NEWSROOM_GRANTS, alsoPublished]),
    );
    await org.indexing();
    let statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await readCard(PUBLISHED)).status);
    }
    assert.deepEqual(
      statuses,
      [200, 200, 200, 429],
      'each grant admits as many reads as its own limit allows',
    );
    assert.deepEqual(
      articleRecords().map((r) => ({ outcome: r.outcome, grant: r.grant })),
      [
        { outcome: 'admitted', grant: READ_GRANT },
        { outcome: 'admitted', grant: 'rules[0].grants[4]' },
        { outcome: 'admitted', grant: 'rules[0].grants[4]' },
        { outcome: 'rate-limited', grant: READ_GRANT },
      ],
      'each read is charged to a grant with budget left, until none has any',
    );
  });

  test('a read is charged to the grant that admitted it, not to another the address may use', async function (assert) {
    await setNewsroomConfig(limitOf(10));
    // Opens drafts, with a budget of its own written out on the grant. The
    // read grant has budget left throughout, and admits no draft.
    let draftsToAnonymous = {
      operation: 'read',
      where: 'actor() == "anonymous" and .status == "draft"',
      rateLimitRequests: '1',
      rateLimitWindowSeconds: '600',
    };
    await org.write(
      'policies/newsroom.json',
      policyCard(ARTICLE, [...NEWSROOM_GRANTS, draftsToAnonymous]),
    );
    await org.indexing();
    assert.strictEqual((await readCard(DRAFT)).status, 200);
    assert.strictEqual(
      (await readCard(DRAFT)).status,
      429,
      "the drafts grant's own limit answers the second read",
    );
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      200,
      'the read grant has budget of its own',
    );
    assert.deepEqual(
      articleRecords().map((r) => ({ outcome: r.outcome, grant: r.grant })),
      [
        { outcome: 'admitted', grant: 'rules[0].grants[4]' },
        { outcome: 'rate-limited', grant: 'rules[0].grants[4]' },
        { outcome: 'admitted', grant: READ_GRANT },
      ],
    );
  });

  test("a grant whose blocklist refuses an address admits none of that address's reads, though another grant lets it in", async function (assert) {
    await setNewsroomConfig({ blockedIps: BLOCKED_RANGE });
    // Open drafts, and their stored bytes, to every address: neither has a
    // blocklist of its own.
    let draftsToAnonymous = 'actor() == "anonymous" and .status == "draft"';
    await org.write(
      'policies/newsroom.json',
      policyCard(ARTICLE, [
        ...NEWSROOM_GRANTS,
        { operation: 'read', where: draftsToAnonymous },
        { operation: 'readSource', where: draftsToAnonymous },
      ]),
    );
    await org.indexing();
    assert.strictEqual(
      (await readCard(DRAFT, BLOCKED_VISITOR)).status,
      200,
      'the grant without a blocklist admits the address',
    );
    unauthenticated(
      await readCard(PUBLISHED, BLOCKED_VISITOR),
      'a card only the blocking grant opens',
      assert,
    );
    // A `HEAD` no grant admits gets the realm's discovery answer, which
    // describes no card.
    let head = (from: string) =>
      request
        .head(new URL(PUBLISHED).pathname)
        .set('Accept', SupportedMimeType.CardJson)
        .set('X-Forwarded-For', from);
    assert.notOk(
      (await head(BLOCKED_VISITOR)).headers['etag'],
      'nor its headers',
    );
    assert.ok(
      (await head(VISITOR)).headers['etag'],
      'which describe the card to an address the blocklist leaves out',
    );
    assert.strictEqual(
      (await readSource(DRAFT, BLOCKED_VISITOR)).status,
      200,
      "the grant without a blocklist serves the draft's stored bytes",
    );
    unauthenticated(
      await readSource(PUBLISHED, BLOCKED_VISITOR),
      'stored bytes only the blocking grant opens',
      assert,
    );
    assert.strictEqual(
      (await readCard(PUBLISHED, VISITOR)).status,
      200,
      'an address the blocklist leaves out reads it',
    );
  });

  test('a request no grant admits costs the caller nothing', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
    });
    for (let i = 0; i < 3; i++) {
      unauthenticated(await readCard(DRAFT), `refused probe ${i}`, assert);
    }
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      200,
      'the budget is untouched',
    );
    assert.deepEqual(
      articleRecords().map((r) => r.outcome),
      ['refused', 'refused', 'refused', 'admitted'],
    );
  });

  test('a limit a grant leaves out is the platform default', async function (assert) {
    await readCard(PUBLISHED);
    let [admitted] = articleRecords();
    assert.strictEqual(admitted?.outcome, 'admitted');
    assert.strictEqual(admitted?.limit?.requestsFrom, 'platform');
    assert.strictEqual(admitted?.limit?.windowSecondsFrom, 'platform');
    assert.strictEqual(admitted?.count, 1);
  });

  test('a limit and blocklist written on the realm config card itself do nothing', async function (assert) {
    let realmConfig = JSON.parse(
      realmConfigCardJSON({
        name: 'Newsroom',
        policy: NEWSROOM_POLICY,
        config: NEWSROOM_CONFIG,
      }),
    );
    realmConfig.data.attributes.anonymousRateLimit = {
      requests: 1,
      windowSeconds: 600,
    };
    realmConfig.data.attributes.anonymousBlocklist = [BLOCKED_RANGE];
    await newsroom.write('realm.json', JSON.stringify(realmConfig));
    await newsroom.indexing();

    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      200,
      'a limit only the realm config names counts for nothing',
    );
    assert.strictEqual(
      (await readCard(PUBLISHED, BLOCKED_VISITOR)).status,
      200,
      'and so does a blocklist only the realm config names',
    );
    assert.strictEqual(
      articleRecords()[0]?.limit?.requestsFrom,
      'platform',
      'the grant counts against the platform default instead',
    );
  });

  test('a blocked address or range gets the 401 an unadmitted caller gets, whatever the grants say', async function (assert) {
    await setNewsroomConfig({ blockedIps: BLOCKED_RANGE });
    let blocked = await readCard(PUBLISHED, BLOCKED_VISITOR);
    unauthenticated(blocked, 'a blocked range', assert);
    assert.strictEqual(
      blocked.text,
      (await readCard(MISSING, VISITOR)).text,
      'indistinguishable from a refusal',
    );
    assert.strictEqual(
      (await readCard(PUBLISHED, VISITOR)).status,
      200,
      'an address outside the range reads',
    );
    let block = articleRecords().find((r) => r.outcome === 'blocked');
    assert.strictEqual(block?.blockReason, 'blocklist');
    assert.strictEqual(block?.clientIP, BLOCKED_VISITOR);
  });

  test('a blocklist entry that is not an address closes the realm to callers who are not signed in', async function (assert) {
    await setNewsroomConfig({ blockedIps: 'the spammer' });
    unauthenticated(await readCard(PUBLISHED), 'any address', assert);
    assert.strictEqual(
      articleRecords().find((r) => r.outcome === 'blocked')?.blockReason,
      'blocklist-invalid',
    );
  });

  test('a caller whose address cannot be worked out is treated as blocked', async function (assert) {
    unauthenticated(await readCard(PUBLISHED, null), 'no address', assert);
    let block = articleRecords().find((r) => r.outcome === 'blocked');
    assert.strictEqual(block?.blockReason, 'ip-undetermined');
    assert.strictEqual(block?.clientIP, null);
  });

  test('the address is the one the load balancer appended, not one the caller wrote', async function (assert) {
    await setNewsroomConfig({
      blockedIps: BLOCKED_RANGE,
      ...limitOf(1),
    });
    let response = await readCard(PUBLISHED, `${VISITOR}, ${BLOCKED_VISITOR}`);
    unauthenticated(response, 'a forged earlier entry', assert);
    assert.strictEqual((await readCard(PUBLISHED, VISITOR)).status, 200);
    assert.strictEqual(
      (await readCard(PUBLISHED, `${BLOCKED_VISITOR}, ${VISITOR}`)).status,
      429,
      'naming another address first does not buy another budget',
    );
  });

  // The org admin asks the policy card what it decides for a caller who isn't
  // signed in.
  async function explainAnonymous(
    policy: string,
    target: string,
    operation = 'read',
  ) {
    let response = await request
      .post(`${new URL(ORG).pathname}_operations`)
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set(
        'Authorization',
        `Bearer ${createJWT(org, ORG_ADMIN, ['read', 'write', 'realm-owner'])}`,
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'explain',
              href: policy,
              data: { actor: '', target, operation },
            },
          ],
        }),
      );
    assertOk(response);
    return response.body['atomic:results'][0];
  }

  function assertOk(response: Response) {
    if (response.status !== 200) {
      throw new Error(`explain answered ${response.status}: ${response.text}`);
    }
  }

  test('explain answers for a caller who is not signed in where the policy opens the operation to one', async function (assert) {
    let published = await explainAnonymous(NEWSROOM_POLICY, PUBLISHED);
    assert.strictEqual(published.actor, null);
    assert.strictEqual(published.decision, 'allowed', 'a published article');
    assert.strictEqual(published.reason, 'granted');
    let draft = await explainAnonymous(NEWSROOM_POLICY, DRAFT);
    assert.strictEqual(draft.decision, 'denied', 'a draft');
    assert.notStrictEqual(
      draft.reason,
      'actor-required',
      'judged against the grants rather than refused for want of an actor',
    );
    let library = await explainAnonymous(
      LIBRARY_POLICY,
      `${LIBRARY}articles/published`,
    );
    assert.strictEqual(
      library.reason,
      'actor-required',
      'a policy that opens nothing tells such a caller to authenticate',
    );
    let update = await explainAnonymous(NEWSROOM_POLICY, PUBLISHED, 'update');
    assert.strictEqual(
      update.decision,
      'denied',
      'a write whose acting user the realm does not name admits nothing',
    );
  });

  test('a capability check answers a caller who is not signed in, counted once for each pair it asks about', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(4),
    });
    let ask = (realm: string, targets: string[]) =>
      request
        .post(`${new URL(realm).pathname}_capabilities`)
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .set('X-Forwarded-For', VISITOR)
        .send({
          checks: targets.map((target) => ({ target, operation: 'read' })),
        });
    let both = await ask(NEWSROOM, [PUBLISHED, DRAFT]);
    assert.strictEqual(both.status, 200, both.text);
    assert.true(both.body.checks[0].allowed, 'a published article');
    assert.false(both.body.checks[1].allowed, 'a draft');
    unauthenticated(
      await ask(LIBRARY, [`${LIBRARY}articles/published`]),
      'a realm whose policy opens nothing',
      assert,
    );
    let before = newsroom.__testOnlyPolicyGateStats().predicateEvaluations;
    let tooMany = await ask(NEWSROOM, [PUBLISHED, PUBLISHED, PUBLISHED]);
    assert.strictEqual(tooMany.status, 429, 'three pairs do not fit in two');
    assert.strictEqual(tooMany.body.errors[0].code, 'rate-limited');
    assert.strictEqual(
      newsroom.__testOnlyPolicyGateStats().predicateEvaluations,
      before,
      'and none of them was checked',
    );
    assert.strictEqual((await ask(NEWSROOM, [PUBLISHED])).status, 200);
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      200,
      'checks and reads draw on one budget',
    );
    assert.strictEqual((await readCard(PUBLISHED)).status, 429);
    let checks = records.filter((r) => r.route.endsWith('/_capabilities'));
    assert.deepEqual(
      checks.map((r) => [r.outcome, r.cost]),
      [
        ['admitted', 2],
        ['rate-limited', 3],
        ['admitted', undefined],
      ],
      'each check is recorded with what it cost',
    );
  });

  test('our own services are measured and never limited or blocked', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
      blockedIps: `${OUR_SERVICES}/32`,
    });
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(
        (await readCard(PUBLISHED, OUR_SERVICES)).status,
        200,
        `read ${i}`,
      );
    }
    unauthenticated(
      await readCard(DRAFT, OUR_SERVICES),
      'still only what a grant admits',
      assert,
    );
    assert.deepEqual(
      articleRecords().map((r) => r.outcome),
      ['infra', 'infra', 'infra', 'refused'],
    );
  });
  test('an address over its limit is turned away before anything it asks for runs, whatever it names', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
    });
    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    let before = newsroom.__testOnlyPolicyGateStats().predicateEvaluations;
    let published = await readCard(PUBLISHED);
    let draft = await readCard(DRAFT);
    let missing = await readCard(MISSING);
    for (let [label, response] of [
      ['a published article', published],
      ['a draft', draft],
      ['a missing article', missing],
    ] as const) {
      assert.strictEqual(response.status, 429, `${label}: 429`);
      assert.strictEqual(response.body.errors[0].code, 'rate-limited');
    }
    // The wait an answer names counts down by the second, so answers a moment
    // apart can name different waits. Everything else is the same.
    let answer = (response: Response) =>
      response.text
        .replace(/Try again in \d+ seconds/, 'Try again in N seconds')
        .replace(/"retryAfterSeconds": \d+/, '"retryAfterSeconds": N');
    assert.strictEqual(
      answer(published),
      answer(draft),
      'the same answer for each',
    );
    assert.strictEqual(answer(published), answer(missing));
    assert.notStrictEqual(
      answer(published),
      published.text,
      'the wait was taken out of the comparison',
    );
    assert.strictEqual(
      newsroom.__testOnlyPolicyGateStats().predicateEvaluations,
      before,
      'no grant was evaluated for any of them',
    );
  });

  test('Clear refuses an address over its limit as unauthenticated, for want of budget, without a response', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
    });
    assert.strictEqual((await readCard(PUBLISHED)).status, 200);
    let cleared = await newsroom.clearRequest(
      new Request(PUBLISHED, {
        headers: {
          Accept: SupportedMimeType.CardJson,
          [CLIENT_IP_HEADER]: VISITOR,
        },
      }),
      { isLocal: false },
    );
    if (!isRefused(cleared)) {
      throw new Error('expected Clear to turn the address away');
    }
    let { kind, reason } = cleared.outcome;
    assert.strictEqual(kind, 'unauthenticated');
    if (reason.code !== 'rate-limited') {
      throw new Error(`expected rate-limited, got ${reason.code}`);
    }
    assert.true(reason.retryAfterSeconds > 0, 'it names when to try again');
    assert.false(
      'response' in reason,
      'the refusal is a value the mapper words',
    );
  });

  test('a redirect, and a HEAD that finds nothing a grant opens, cost nothing', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
    });
    let redirect = await readCard(`${PUBLISHED}.json`);
    assert.strictEqual(redirect.status, 302, 'the .json spelling redirects');
    for (let [label, url, accept] of [
      ['a draft', DRAFT, SupportedMimeType.CardJson],
      ['a missing article', MISSING, SupportedMimeType.CardJson],
      ["a draft's bytes", `${DRAFT}.json`, SupportedMimeType.CardSource],
      [
        "a missing article's bytes",
        `${MISSING}.json`,
        SupportedMimeType.CardSource,
      ],
    ] as const) {
      let head = await request
        .head(new URL(url).pathname)
        .set('Accept', accept)
        .set('X-Forwarded-For', VISITOR);
      assert.notStrictEqual(head.status, 429, `${label}: not counted`);
      assert.notOk(head.headers['etag'], `${label}: describes no card`);
    }
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      200,
      'the budget is untouched',
    );
    assert.deepEqual(
      articleRecords().map((r) => r.outcome),
      ['refused', 'refused', 'refused', 'refused', 'admitted'],
      'the HEADs are refusals and the redirect is nothing',
    );
  });

  test('a HEAD of a card a grant opens answers as its GET does, and is counted', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(2),
    });
    let head = await request
      .head(new URL(PUBLISHED).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('X-Forwarded-For', VISITOR);
    assert.strictEqual(head.status, 200, 'the HEAD is answered');
    assert.true(
      String(head.headers['content-type']).startsWith(
        SupportedMimeType.CardJson,
      ),
      'with the headers of the card it names',
    );
    let get = await readCard(PUBLISHED);
    assert.strictEqual(get.status, 200);
    assert.strictEqual(
      head.headers['etag'],
      get.headers['etag'],
      'the same validator as the GET',
    );
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      429,
      'the HEAD and the GET each used a unit',
    );
  });

  test('a caller cannot name its own address or claim to be one of our services', async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
    });
    let forged = () =>
      readCard(PUBLISHED)
        .set('X-Boxel-Client-Class', 'infra')
        .set('X-Boxel-Client-IP', OTHER_VISITOR);
    assert.strictEqual((await forged()).status, 200);
    assert.strictEqual(
      (await forged()).status,
      429,
      'still counted, under its own address',
    );
    let recorded = articleRecords();
    assert.deepEqual(
      recorded.map((r) => [r.outcome, r.clientIP]),
      [
        ['admitted', VISITOR],
        ['rate-limited', VISITOR],
      ],
    );
  });

  test("a stylesheet that goes with a card's markup is served, and counts for nothing", async function (assert) {
    await setNewsroomConfig({
      ...limitOf(1),
    });
    let interned = (await db.execute(
      `SELECT hash FROM scoped_css WHERE realm_url = $1 LIMIT 1`,
      { bind: [NEWSROOM] },
    )) as { hash: string }[];
    assert.strictEqual(
      interned.length,
      1,
      'precondition: indexing interned the article stylesheet',
    );
    let path = `${new URL(NEWSROOM).pathname}_scoped-css/article.gts.md5-${interned[0].hash}.glimmer-scoped.css`;
    for (let i = 0; i < 3; i++) {
      let response = await request
        .get(path)
        .set('Accept', SupportedMimeType.All)
        .set('X-Forwarded-For', VISITOR);
      assert.strictEqual(response.status, 200, `stylesheet ${i}`);
    }
    assert.strictEqual(
      (await readCard(PUBLISHED)).status,
      200,
      'the budget is untouched',
    );
  });

  test('an archived realm answers a caller a grant admits with its seal, and anyone else as when it was active', async function (assert) {
    let draftActive = await readCard(DRAFT);
    await archiveRealm(db, new URL(NEWSROOM));
    try {
      let published = await readCard(PUBLISHED);
      assert.strictEqual(published.status, 403, 'a published article: 403');
      assert.strictEqual(published.body.errors[0].code, 'archived');
      let draft = await readCard(DRAFT);
      unauthenticated(draft, 'a draft', assert);
      assert.strictEqual(draft.text, draftActive.text, 'as when it was active');
      unauthenticated(await readCard(MISSING), 'a missing article', assert);
    } finally {
      await unarchiveRealm(db, new URL(NEWSROOM));
    }
  });

  test('a module a code grant opens to a caller who is not signed in is served privately from the module cache, and counted', async function (assert) {
    // The newsroom's rule on its articles, and one beside it that opens every
    // module to such callers, two requests at a time.
    await org.write(
      'policies/newsroom.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            rules: [
              { targetType: ARTICLE, grants: NEWSROOM_GRANTS },
              {
                targetType: TS_FILE_DEF,
                grants: [
                  {
                    operation: 'readSource',
                    where: 'actor() == "anonymous"',
                    rateLimitRequests: '2',
                    rateLimitWindowSeconds: '600',
                  },
                ],
              },
            ],
          },
          meta: { adoptsFrom: REALM_POLICY },
        },
      }),
    );
    await org.indexing();
    await clearOfRateLimitWindowEdge({ windowSeconds: 600 });
    let importModule = (headers: Record<string, string> = {}) => {
      let req = request
        .get(`${new URL(NEWSROOM).pathname}article`)
        .set('Accept', '*/*')
        .set('X-Forwarded-For', VISITOR);
      for (let [name, value] of Object.entries(headers)) {
        req = req.set(name, value);
      }
      return req;
    };
    // A reader's import compiles the module.
    let read = await request
      .get(`${new URL(NEWSROOM).pathname}article`)
      .set('Accept', '*/*')
      .set('Authorization', `Bearer ${createJWT(newsroom, READER, ['read'])}`);
    assert.strictEqual(read.status, 200, 'a reader imports the module');
    let compiles = newsroom.__testOnlyGetTranspileCallCount();
    let served = await importModule();
    assert.strictEqual(served.status, 200, 'the module is served');
    assert.strictEqual(served.get('content-type'), 'text/javascript');
    assert.true(
      /^private\b/.test(served.get('cache-control') ?? ''),
      'privately',
    );
    assert.strictEqual(
      served.get('x-boxel-cache'),
      'hit',
      "from the module cache the reader's import filled",
    );
    assert.strictEqual(
      newsroom.__testOnlyGetTranspileCallCount() - compiles,
      0,
      'without a compile',
    );
    assert.strictEqual(served.text, read.text, 'the module the reader imports');
    let revalidated = await importModule({
      'If-None-Match': served.get('etag')!,
    });
    assert.strictEqual(revalidated.status, 304, 'and revalidated');
    let over = await importModule();
    assert.strictEqual(over.status, 429, 'each of which was counted');
    assert.strictEqual(over.body.errors[0].code, 'rate-limited');
    assert.deepEqual(
      records
        .filter((record) => record.route.endsWith('/article'))
        .map(({ outcome, grant }) => ({ outcome, grant })),
      [
        { outcome: 'admitted', grant: 'rules[1].grants[0]' },
        { outcome: 'admitted', grant: 'rules[1].grants[0]' },
        { outcome: 'rate-limited', grant: 'rules[1].grants[0]' },
      ],
      'and recorded against the code grant, the cache hit included',
    );
    assert.strictEqual(
      newsroom.__testOnlyGetTranspileCallCount() - compiles,
      0,
      'and the request over the limit compiled nothing',
    );
  });

  test('what no anonymous grant can open stays closed to a caller who is not signed in', async function (assert) {
    let path = new URL(NEWSROOM).pathname;
    let document = article('Breaking', 'published');
    let closed: [string, () => Test][] = [
      [
        'a card+html read',
        () => readCard(PUBLISHED, VISITOR, SupportedMimeType.CardHtml),
      ],
      [
        'a search',
        () =>
          request
            .post(`${path}_search`)
            .set('X-HTTP-Method-Override', 'QUERY')
            .set('Accept', SupportedMimeType.CardJson)
            .set('Content-Type', 'application/json')
            .set('X-Forwarded-For', VISITOR)
            .send(JSON.stringify({ filter: { type: ARTICLE } })),
      ],
      [
        'an operations batch that creates',
        () =>
          request
            .post(`${path}_operations`)
            .set('Accept', SupportedMimeType.BoxelOperations)
            .set('Content-Type', SupportedMimeType.BoxelOperations)
            .set('X-Forwarded-For', VISITOR)
            .send(
              JSON.stringify({
                'boxel:operations': [
                  {
                    op: 'invoke',
                    'boxel:name': 'create',
                    data: JSON.parse(document).data,
                  },
                ],
              }),
            ),
      ],
      [
        'a card+json create',
        () =>
          request
            .post(path)
            .set('Accept', SupportedMimeType.CardJson)
            .set('X-Forwarded-For', VISITOR)
            .send(document),
      ],
      [
        'a card+json update',
        () =>
          request
            .patch(new URL(PUBLISHED).pathname)
            .set('Accept', SupportedMimeType.CardJson)
            .set('X-Forwarded-For', VISITOR)
            .send(document),
      ],
      [
        'a card+json delete',
        () =>
          request
            .delete(new URL(PUBLISHED).pathname)
            .set('Accept', SupportedMimeType.CardJson)
            .set('X-Forwarded-For', VISITOR),
      ],
    ];
    for (let [label, send] of closed) {
      assert.strictEqual((await send()).status, 401, `${label}: 401`);
    }
    assert.deepEqual(
      articleRecords().filter((r) => r.outcome !== 'refused'),
      [],
      'and none of them is admitted',
    );
  });
});

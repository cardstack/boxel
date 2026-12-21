import QUnit from 'qunit';
const { module, test } = QUnit;

import { basename } from 'path';
import {
  fromScratchIndex,
  incrementalIndex,
  IndexWriter,
  logger,
  presentsAsRenderSession,
  RENDER_SESSION_RENEWAL_MS,
  renewedRenderSessions,
  renderSessionSecret,
  VirtualNetwork,
  type DefinitionLookup,
  type Prerenderer,
  type QueuePublisher,
  type Reader,
  type RenderVisitResponse,
} from '@cardstack/runtime-common';
import type { TaskArgs } from '@cardstack/runtime-common/tasks/index';
import { prerenderHtml } from '@cardstack/runtime-common/tasks/prerender-html';
import type { PgAdapter } from '@cardstack/postgres';
import { buildCreatePrerenderAuth } from '../prerender/auth.ts';
import { renderActorFor } from '../prerender/render-runner.ts';
import { verifyJWT } from '../jwt.ts';
import {
  createJWT,
  retrieveRenderSessionClaim,
  retrieveTokenClaim,
} from '../utils/jwt.ts';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

const secretSeed = 'prerender-auth-test-seed';
const userId = '@user:localhost';

// A token's claims, verified under the key its family is signed with.
function claimsFor(auth: string, realm: string) {
  let sessions = JSON.parse(auth) as Record<string, string>;
  let token = sessions[realm];
  return verifyJWT(
    token,
    presentsAsRenderSession(token)
      ? renderSessionSecret(secretSeed)
      : secretSeed,
  );
}

module(basename(import.meta.filename), function (hooks) {
  let realNow = Date.now;
  hooks.afterEach(function () {
    Date.now = realNow;
  });

  test('a job that outlasts its first render sessions still renders with good ones', function (assert) {
    let realm = 'http://realm-server.example/user/realm/';
    let createPrerenderAuth = buildCreatePrerenderAuth(secretSeed);
    let mints = 0;
    let sessions = renewedRenderSessions(() => {
      mints++;
      return createPrerenderAuth(
        userId,
        { [realm]: ['read'] },
        { realmAuthority: true },
      );
    });
    let start = realNow();
    let first = '';
    let leastSecondsLeft = Infinity;
    let hours = 5;
    for (let minute = 0; minute <= hours * 60; minute++) {
      Date.now = () => start + minute * 60 * 1000;
      let auth = sessions();
      first ||= auth;
      // Throws once the token has expired.
      let { exp } = claimsFor(auth, realm);
      leastSecondsLeft = Math.min(leastSecondsLeft, exp - Date.now() / 1000);
    }
    assert.throws(
      () => claimsFor(first, realm),
      /expired/,
      'the job outlasted its first sessions',
    );
    assert.true(
      leastSecondsLeft >= 10 * 60,
      `every visit has at least 10 minutes left (least: ${leastSecondsLeft}s)`,
    );
    assert.true(
      mints <= hours * 12 + 1,
      `sessions are reused between renewals (${mints} mints)`,
    );
  });

  test('a given realm server URL is used for every realm', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
    );
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      'http://other.example/user/realm/': ['read', 'write'],
    });
    assert.strictEqual(
      claimsFor(auth, '@cardstack/base/').realmServerURL,
      'http://realm-server.example/',
    );
    assert.strictEqual(
      claimsFor(auth, 'http://other.example/user/realm/').realmServerURL,
      'http://realm-server.example/',
    );
  });

  test('a prefix-form realm id resolves to the origin of its mapped URL', function (assert) {
    let virtualNetwork = new VirtualNetwork();
    virtualNetwork.addRealmMapping(
      '@cardstack/base/',
      'http://localhost:4201/base/',
    );
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      undefined,
      (realm) => virtualNetwork.toURL(realm),
    );
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      'http://localhost:4202/test/': ['read', 'write'],
    });

    let baseClaims = claimsFor(auth, '@cardstack/base/');
    assert.strictEqual(baseClaims.realm, '@cardstack/base/');
    assert.strictEqual(baseClaims.realmServerURL, 'http://localhost:4201/');
    assert.deepEqual(baseClaims.permissions, ['read']);
    assert.strictEqual(
      claimsFor(auth, 'http://localhost:4202/test/').realmServerURL,
      'http://localhost:4202/',
    );
  });

  test('a realm whose URL cannot be determined gets no token, and the others still do', function (assert) {
    let virtualNetwork = new VirtualNetwork();
    virtualNetwork.addRealmMapping(
      '@cardstack/base/',
      'http://localhost:4201/base/',
    );
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      undefined,
      (realm) => virtualNetwork.toURL(realm),
    );
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      '@cardstack/catalog/': ['read'],
    });
    let sessions = JSON.parse(auth) as Record<string, string>;
    assert.deepEqual(Object.keys(sessions), ['@cardstack/base/']);
    assert.strictEqual(
      claimsFor(auth, '@cardstack/base/').realmServerURL,
      'http://localhost:4201/',
    );
  });

  test('a prefix-form realm id with no resolver gets no token', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(secretSeed);
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      'http://localhost:4202/test/': ['read'],
    });
    let sessions = JSON.parse(auth) as Record<string, string>;
    assert.deepEqual(Object.keys(sessions), ['http://localhost:4202/test/']);
  });

  test('a realm-authority session carries the claim on every token, and an ordinary one on none', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
    );
    let permissions = {
      'http://localhost:4202/test/': ['read' as const, 'realm-owner' as const],
      'http://localhost:4202/other/': ['read' as const],
    };

    let authority = createPrerenderAuth(userId, permissions, {
      realmAuthority: true,
    });
    let authoritySessions = JSON.parse(authority) as Record<string, string>;
    for (let realm of Object.keys(permissions)) {
      assert.true(
        claimsFor(authority, realm).realmAuthority,
        `the token for ${realm} says it is a realm-authority session`,
      );
      assert.deepEqual(
        claimsFor(authority, realm).renderSession,
        { scope: 'owner-read-set' },
        `the token for ${realm} is a render session`,
      );
      assert.throws(
        () => verifyJWT(authoritySessions[realm], secretSeed),
        `the token for ${realm} is not signed with the bare seed`,
      );
    }

    let ordinary = createPrerenderAuth(userId, permissions);
    for (let realm of Object.keys(permissions)) {
      assert.strictEqual(
        claimsFor(ordinary, realm).realmAuthority,
        undefined,
        `the token for ${realm} carries no claim`,
      );
      assert.strictEqual(
        claimsFor(ordinary, realm).renderSession,
        undefined,
        `the token for ${realm} is not a render session`,
      );
    }
  });

  test("a token is refused when it claims a family other than its key's", function (assert) {
    let claims = {
      user: userId,
      sessionRoom: '',
      realmAuthority: true as const,
      renderSession: { scope: 'owner-read-set' as const },
    };
    let underBareSeed = `Bearer ${createJWT(claims, secretSeed)}`;
    assert.throws(
      () => retrieveTokenClaim(underBareSeed, secretSeed),
      'a render session signed under the bare seed is refused there',
    );

    let underRenderKey = `Bearer ${createJWT(claims, renderSessionSecret(secretSeed))}`;
    assert.true(
      retrieveRenderSessionClaim(underRenderKey, secretSeed).realmAuthority,
      'a render session signed under its own key is accepted',
    );

    let plainUnderRenderKey = `Bearer ${createJWT(
      { user: userId, sessionRoom: '' },
      renderSessionSecret(secretSeed),
    )}`;
    assert.throws(
      () => retrieveRenderSessionClaim(plainUnderRenderKey, secretSeed),
      'a session that is not a render session is refused under the render key',
    );
  });

  module('a job that visits many files', function (hooks) {
    let adapter: PgAdapter;
    let jobId = 4_000_000;
    let files = ['a.txt', 'b.txt'].map((name) => `${testRealm}${name}`);
    let changes = files.map((url) => ({ url, operation: 'update' as const }));

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
    });

    hooks.afterEach(async function () {
      Date.now = realNow;
      await closeTestPgAdapter(adapter);
    });

    // The sessions each visit of a job got, when every visit takes as long as
    // a set of sessions is used for. A job starts at most one visit ahead.
    async function sessionsOfEachVisit(
      runJob: (
        args: TaskArgs,
        shared: {
          realmURL: string;
          realmUsername: string;
          jobInfo: {
            jobId: number;
            reservationId: number;
            priority: number;
            queueWaitMs: null;
            concurrencyGroup: null;
            laneFamily: null;
          };
        },
      ) => Promise<unknown>,
    ): Promise<string[]> {
      let mints = 0;
      let used: string[] = [];
      let elapsed = 0;
      Date.now = () => realNow() + elapsed;
      let reader: Reader = {
        readFile: async (url: URL) =>
          files.includes(url.href)
            ? { content: 'text', lastModified: 1, path: url.href }
            : undefined,
        readStream: async () => undefined,
        mtimes: async () => Object.fromEntries(files.map((url) => [url, 1])),
      };
      let args: TaskArgs = {
        dbAdapter: adapter,
        queuePublisher: {
          publish: async () => {
            throw new Error('this job enqueues nothing the test needs');
          },
          destroy: async () => {},
        } as unknown as QueuePublisher,
        indexWriter: new IndexWriter(adapter),
        prerenderer: {
          async prerenderVisit({ auth }: { auth: string }) {
            used.push(auth);
            elapsed += RENDER_SESSION_RENEWAL_MS;
            return {
              fileExtract: {
                id: 'extract',
                nonce: 'nonce',
                status: 'ready',
                searchDoc: {},
                resource: null,
                deps: [],
                types: ['https://cardstack.com/base/card-api/FileDef'],
              },
            } as unknown as RenderVisitResponse;
          },
          async releaseBatch() {},
        } as unknown as Prerenderer,
        definitionLookup: {} as DefinitionLookup,
        virtualNetwork: new VirtualNetwork(),
        log: logger('prerender-auth-test'),
        matrixURL: 'http://localhost:8008',
        matrixServerName: 'localhost',
        skipPrerenderHtmlRealms: [testRealm],
        getReader: () => reader,
        getAuthedFetch: async () =>
          (async () => {
            throw new Error('this job fetches nothing the test needs');
          }) as unknown as typeof globalThis.fetch,
        createPrerenderAuth: () => `sessions-${++mints}`,
        reportStatus: () => {},
      };
      await runJob(args, {
        realmURL: testRealm,
        realmUsername: 'test_realm',
        jobInfo: {
          jobId: jobId++,
          reservationId: 1,
          priority: 0,
          queueWaitMs: null,
          concurrencyGroup: null,
          laneFamily: null,
        },
      });
      return used;
    }

    test('a from-scratch index renews its render sessions between visits', async function (assert) {
      assert.deepEqual(
        await sessionsOfEachVisit((args, shared) =>
          fromScratchIndex(args)({ ...shared, clearLastModified: false }),
        ),
        ['sessions-1', 'sessions-2'],
      );
    });

    test('an incremental index renews its render sessions between visits', async function (assert) {
      assert.deepEqual(
        await sessionsOfEachVisit((args, shared) =>
          incrementalIndex(args)({
            ...shared,
            changes,
            dependents: [],
            ignoreData: {},
            coalescedCallers: [],
            deferPrerenderHtml: false,
            carriedPrerenderHtmlChanges: [],
            readsOwnWrite: false,
            announcesOwnWrite: false,
            receivedHandOff: false,
            realmEvents: false,
            runIndexing: null,
          }),
        ),
        ['sessions-1', 'sessions-2'],
      );
    });

    test('an HTML render job renews its render sessions between visits', async function (assert) {
      assert.deepEqual(
        await sessionsOfEachVisit((args, shared) =>
          prerenderHtml(args)({
            ...shared,
            changes,
            spawningIndexPasses: [],
            generation: 0,
            loaderEpoch: 'epoch',
            spawningJobId: null,
            coalescedPublishes: null,
            preWarm: false,
            announce: false,
            runIndexing: null,
          }),
        ),
        ['sessions-1', 'sessions-2'],
      );
    });
  });

  module('the actor a render runs as', function () {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
    );
    let permissions = {
      'http://localhost:4202/test/': ['read' as const],
      'http://localhost:4202/other/': ['read' as const],
    };

    test('ordinary sessions for one user run as that user', function (assert) {
      assert.strictEqual(
        renderActorFor(createPrerenderAuth(userId, permissions)),
        userId,
      );
    });

    test('realm-authority sessions run as nobody', function (assert) {
      assert.strictEqual(
        renderActorFor(
          createPrerenderAuth(userId, permissions, { realmAuthority: true }),
        ),
        null,
      );
    });

    test('an anonymous render, with no session, runs as nobody', function (assert) {
      assert.strictEqual(renderActorFor('{}'), null);
    });

    test('sessions naming more than one user run as nobody', function (assert) {
      let mine = JSON.parse(
        createPrerenderAuth(userId, {
          'http://localhost:4202/test/': ['read'],
        }),
      );
      let theirs = JSON.parse(
        createPrerenderAuth('@someone-else:localhost', {
          'http://localhost:4202/other/': ['read'],
        }),
      );
      assert.strictEqual(
        renderActorFor(JSON.stringify({ ...mine, ...theirs })),
        null,
      );
    });

    test('auth that cannot be read runs as nobody', function (assert) {
      let nullPayload = `x.${Buffer.from('null').toString('base64url')}.y`;
      for (let [label, auth] of [
        ['not JSON', 'not json'],
        ['a token that is not a string', JSON.stringify({ realm: 42 })],
        ['a token that is not a JWT', JSON.stringify({ realm: 'opaque' })],
        [
          'a token whose claims are null',
          JSON.stringify({ realm: nullPayload }),
        ],
      ]) {
        assert.strictEqual(renderActorFor(auth), null, label);
      }
    });
  });
});

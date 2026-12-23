import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
const { ensureDirSync, writeFileSync, writeJSONSync } = fsExtra;
import sinon from 'sinon';
import { dirSync } from 'tmp';
import type { SuperTest, Test } from 'supertest';
import type { RealmHttpServer as Server } from '../server.ts';
import type { Realm } from '@cardstack/runtime-common';
import {
  CachingDefinitionLookup,
  REALM_FILE_CHANGES_CHANNEL,
  REALM_INDEX_UPDATED_CHANNEL,
  RealmIndexUpdater,
  SupportedMimeType,
  param,
  query,
  userInitiatedPriority,
  type Prerenderer,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { ModuleCacheCoordinator } from '../lib/module-cache-coordination.ts';
import { RealmFileChangesListener } from '../lib/realm-file-changes-listener.ts';
import {
  setupPermissionedRealmCached,
  setupDB,
  createJWT,
  createRealm,
  createVirtualNetwork,
  getTestPrerenderer,
  testCreatePrerenderAuth,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';
import { writeAndSettlePrerenderHtml } from './helpers/indexing.ts';

// CS-11028: regression coverage for the persist-after-invalidate race in
// Realm.#transpiledModuleCache. The scenario: reader A enters fallbackHandle for
// foo.gts, snapshots the module-cache generation, then awaits transpileJS
// (50–500 ms). While A is in-flight, invalidateCache(foo.gts) runs —
// synchronously bumping the per-path generation and clearing whatever was
// in the cache (a no-op if A hadn't filled it yet). Without the fix A's
// post-transpile #transpiledModuleCache.set re-fills the slot with pre-invalidation
// bytes, so the next reader sees stale code until something else triggers
// another invalidate. The fix snapshots the generation BEFORE the first
// await and discards the cache write when the generation moved.
//
// The tests below race a real .gts transpile against invalidateCache /
// __testOnlyClearCaches by firing the request, waiting a generous slice
// (50 ms) for fallbackHandle to reach its snapshot and enter transpileJS,
// then issuing the invalidate synchronously. .gts transpiles are
// reliably > 50 ms (babel + ember-template-compilation + decorator
// transforms + scoped-css), so the invalidate lands inside the race
// window. The observable assertion is on the subsequent request's
// `x-boxel-cache` header — a miss proves A's cache write was discarded.
module(basename(import.meta.filename), function () {
  module(
    'Realm.#transpiledModuleCache invalidate-during-transpile race',
    function (hooks) {
      let realmURL = new URL('http://127.0.0.1:4444/test/');
      let testRealm: Realm;
      let request: RealmRequest;
      let dbAdapter: PgAdapter;

      function onRealmSetup(args: {
        testRealm: Realm;
        testRealmHttpServer: Server;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
      }

      // Writes the modules a test starts from and waits for the render job
      // the write starts. That job can load a module, which fills the
      // transpile cache these tests expect to miss.
      function writeModules(files: Record<string, string>): Promise<void> {
        return writeAndSettlePrerenderHtml(dbAdapter, testRealm, files);
      }

      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          user: ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        onRealmSetup,
      });

      const transpilerHeavySource = `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class RaceCard extends CardDef {
        @field name = contains(StringField);
        @field title = contains(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-race-isolated>
              <h1><@fields.name/></h1>
              <h2><@fields.title/></h2>
            </div>
          </template>
        }
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <span data-test-race-embedded><@fields.name/></span>
          </template>
        }
      }
    `;

      function authHeader() {
        return `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
      }

      // supertest's Test is a thenable — the HTTP request fires the first
      // time .then() is called. Adding an identity .then() now forces the
      // dispatch so the caller can race other work against the in-flight
      // request instead of waiting for an `await` to start it.
      function fireRequest(path: string): Promise<unknown> {
        return request
          .get(`/${path}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader())
          .then((r) => r);
      }

      test('in-flight transpile result is dropped when invalidateCache fires concurrently', async function (assert) {
        let modulePath = 'race-invalidate.gts';
        await writeModules({ [modulePath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        let inflight = fireRequest(modulePath);
        // Wait long enough for fallbackHandle to reach its snapshot and
        // enter transpileJS. .gts transpiles take 50–500 ms; 50 ms is a
        // comfortable window for the request to reach the snapshot point.
        await new Promise((resolve) => setTimeout(resolve, 50));

        // Invalidate mid-transpile. The generation counter bumps; A's
        // post-transpile #transpiledModuleCache.set will compare its snapshot against
        // the now-bumped counter and skip the write.
        testRealm.invalidateCache(modulePath);

        let response = (await inflight) as { status: number };
        assert.strictEqual(
          response.status,
          200,
          'in-flight request still serves pre-invalidation bytes — the response is a function of what A read at request time',
        );

        let nextResponse = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());

        assert.strictEqual(
          nextResponse.headers['x-boxel-cache'],
          'miss',
          'next request is a cache miss — A’s pre-invalidation transpile did not re-fill the slot invalidate cleared',
        );
      });

      test('invalidateCache of an unrelated path does not drop the in-flight cache write', async function (assert) {
        let primaryPath = 'race-primary.gts';
        let unrelatedPath = 'race-unrelated.gts';
        await writeModules({
          [primaryPath]: transpilerHeavySource,
          [unrelatedPath]: transpilerHeavySource,
        });
        testRealm.__testOnlyClearCaches();

        let inflight = fireRequest(primaryPath);
        await new Promise((resolve) => setTimeout(resolve, 50));

        // Invalidate a DIFFERENT path mid-transpile. The per-path counter
        // for primaryPath is unchanged, so A's cache.set proceeds normally.
        testRealm.invalidateCache(unrelatedPath);

        let response = (await inflight) as { status: number };
        assert.strictEqual(response.status, 200);

        let nextResponse = await request
          .get(`/${primaryPath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());

        assert.strictEqual(
          nextResponse.headers['x-boxel-cache'],
          'hit',
          'cross-path invalidate did not poison the in-flight cache write — per-path scoping is correct',
        );
      });

      test('in-flight transpile to an extensionless alias is dropped when invalidateCache targets the canonical path', async function (assert) {
        // getFileWithFallbacks lets a request for /race-alias resolve to
        // race-alias.gts. The cache entry is then stored under "race-alias"
        // (the request's localPath) but its canonicalPath is "race-alias.gts".
        // invalidateCache fires against the canonical, so the discard
        // check has to compare snapshot vs current generation for the
        // canonical path — checking only localPath would miss the race
        // and leave the "race-alias" alias serving stale bytes.
        let canonicalPath = 'race-alias.gts';
        let aliasPath = 'race-alias';
        await writeModules({ [canonicalPath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        let inflight = fireRequest(aliasPath);
        await new Promise((resolve) => setTimeout(resolve, 50));

        testRealm.invalidateCache(canonicalPath);

        let response = (await inflight) as { status: number };
        assert.strictEqual(response.status, 200);

        // Next request to the extensionless alias: must be a cache miss.
        // Without the canonical-aware discard check this comes back as
        // 'hit' because the pre-invalidation transpile re-filled the
        // alias slot.
        let aliasResponse = await request
          .get(`/${aliasPath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());
        assert.strictEqual(
          aliasResponse.headers['x-boxel-cache'],
          'miss',
          'alias request is a cache miss — the canonical-aware discard caught the race',
        );

        // The canonical request side already worked before this fix
        // (#transpiledModuleCache.invalidate cleared the canonical entry), but
        // verify it still misses so the fix doesn't regress it.
        let canonicalResponse = await request
          .get(`/${canonicalPath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());
        assert.strictEqual(
          canonicalResponse.headers['x-boxel-cache'],
          'miss',
          'canonical request is a cache miss too — fresh transpile served',
        );
      });

      test('in-flight transpile result is dropped when testRealm.write fires concurrently (user-visible bug)', async function (assert) {
        // The original bug report: "file edited and saved, host page reload
        // serves the pre-edit module bytes." A user write goes through
        // writeMany, which used to mutate #transpiledModuleCache directly without
        // bumping the generation counter — letting an in-flight transpile's
        // post-await cache.set silently fill the slot writeMany just
        // cleared. This test exercises the same code path the user does.
        let modulePath = 'race-write.gts';
        await writeModules({ [modulePath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        let inflight = fireRequest(modulePath);
        await new Promise((resolve) => setTimeout(resolve, 50));

        // The "user edits the file" path: writeMany bumps the path's
        // generation and clears the cache entry. A's transpile (in flight
        // against pre-edit bytes) must drop its cache.set.
        await testRealm.write(
          modulePath,
          transpilerHeavySource.replace('RaceCard', 'EditedCard'),
        );

        let response = (await inflight) as { status: number };
        assert.strictEqual(response.status, 200);

        let nextResponse = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());

        assert.strictEqual(
          nextResponse.headers['x-boxel-cache'],
          'miss',
          'next request is a cache miss — the pre-edit transpile did not re-fill the slot writeMany cleared',
        );
      });

      test('in-flight transpile result is dropped when __testOnlyClearCaches fires concurrently', async function (assert) {
        let modulePath = 'race-clear.gts';
        await writeModules({ [modulePath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        let inflight = fireRequest(modulePath);
        await new Promise((resolve) => setTimeout(resolve, 50));

        // Global wipe mid-transpile. The path-level counter is reset to 0
        // alongside A's snapshot value, so only the global counter
        // distinguishes pre/post-wipe — that's what catches the race here.
        testRealm.__testOnlyClearCaches();

        let response = (await inflight) as { status: number };
        assert.strictEqual(response.status, 200);

        let nextResponse = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());

        assert.strictEqual(
          nextResponse.headers['x-boxel-cache'],
          'miss',
          'next request is a cache miss — the global generation bump catches the race that the path counter alone would miss',
        );
      });
    },
  );

  // CS-11029: concurrent same-path readers used to each independently call
  // transpileJS (50–500 ms of babel + ember-template-compilation +
  // decorator transforms). The in-flight dedup map coalesces them onto a
  // single transpile; later waiters await the same promise. The realm
  // tracks a monotonic transpile counter exposed via
  // __testOnlyGetTranspileCallCount so the tests can assert "exactly one
  // transpile call" directly rather than inferring it from timing.
  module(
    'Realm.#transpiledModuleCache in-flight transpile dedup',
    function (hooks) {
      let realmURL = new URL('http://127.0.0.1:4444/test/');
      let testRealm: Realm;
      let request: RealmRequest;
      let dbAdapter: PgAdapter;

      function onRealmSetup(args: {
        testRealm: Realm;
        testRealmHttpServer: Server;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
      }

      function writeModules(files: Record<string, string>): Promise<void> {
        return writeAndSettlePrerenderHtml(dbAdapter, testRealm, files);
      }

      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          user: ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        onRealmSetup,
      });

      const transpilerHeavySource = `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class DedupCard extends CardDef {
        @field name = contains(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-dedup><@fields.name/></div>
          </template>
        }
      }
    `;

      function authHeader() {
        return `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
      }

      function fireRequest(path: string): Promise<{ status: number }> {
        return request
          .get(`/${path}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader())
          .then((r) => r as { status: number });
      }

      // Poll the realm's in-flight counter until it matches `expected`,
      // up to `timeoutMs`. Fixed-time setTimeout()s are unreliable in CI
      // — request startup latency can exceed the wait window — so the
      // tests below use this helper together with __testOnlyDelayTranspile
      // to deterministically observe inflight state without racing real
      // .gts transpile timing.
      async function waitForInflight(
        expected: number,
        timeoutMs = 5000,
      ): Promise<void> {
        let deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (testRealm.__testOnlyGetInFlightTranspileCount() === expected) {
            return;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(
          `timed out waiting for in-flight count to reach ${expected}; saw ${testRealm.__testOnlyGetInFlightTranspileCount()}`,
        );
      }

      // Same shape as waitForInflight but polls the join counter — the
      // dedup tests use it to confirm a concurrent caller actually
      // joined an in-flight entry before releasing the gate. Without
      // this signal, an error-path test using a real .gts that throws
      // fast at babel can settle the first caller (and run its identity-
      // checked .finally cleanup) before the second caller's HTTP
      // request reaches #transpileModuleDeduped — at which point the
      // second caller installs its own pending and the "shared one
      // transpile" assertion fails non-deterministically on CI under
      // load. Together with __testOnlyDelayTranspile this gives the
      // tests an explicit "B has joined" handle.
      async function waitForJoinCount(
        expected: number,
        timeoutMs = 5000,
      ): Promise<void> {
        let deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (testRealm.__testOnlyGetTranspileJoinCount() === expected) {
            return;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(
          `timed out waiting for join count to reach ${expected}; saw ${testRealm.__testOnlyGetTranspileJoinCount()}`,
        );
      }

      // Timestamped event log used by the dedup tests to capture the
      // hook entries, gate releases, counter readings, and HTTP responses
      // around the concurrent-arrive window. Dumped to stderr only on
      // assertion failure, so a CI flake leaves a forensic trail in the
      // realm-server log artifacts that future investigations can grep
      // for the event timeline. `assert.pushResult({ result: true })`
      // does NOT work here: this repo's QUnit JUnit reporter only
      // serializes `data.errors` for failed tests, so passing diagnostic
      // rows are silently dropped from the CI report.
      //
      // A failed assertion does not throw, so a test that reaches its last
      // line has not necessarily passed. `watch` records every failed
      // assertion, and `shouldDump` is true when one failed or the test threw.
      function createDiagLog(testLabel: string) {
        let started = Date.now();
        let events: string[] = [];
        let sawFailedAssertion = false;
        return {
          watch(assert: Assert) {
            let pushResult = assert.pushResult.bind(assert);
            assert.pushResult = (result) => {
              if (!result.result) {
                sawFailedAssertion = true;
              }
              pushResult(result);
            };
          },
          shouldDump(reachedEnd: boolean) {
            return !reachedEnd || sawFailedAssertion;
          },
          note(label: string, extra: Record<string, unknown> = {}) {
            let snapshot = {
              t: Date.now() - started,
              inflight: testRealm.__testOnlyGetInFlightTranspileCount(),
              transpileCalls: testRealm.__testOnlyGetTranspileCallCount(),
              joinCount: testRealm.__testOnlyGetTranspileJoinCount(),
              ...extra,
            };
            events.push(`[${label}] ${JSON.stringify(snapshot)}`);
          },
          dump() {
            console.error(`[dedup-flake-diag] test=${testLabel}`);
            for (let line of events) {
              console.error(`[dedup-flake-diag]   ${line}`);
            }
          },
        };
      }

      test('N concurrent same-path readers trigger exactly one transpile call', async function (assert) {
        let modulePath = 'dedup-same-path.gts';
        await writeModules({ [modulePath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        // Park A at the gate so the in-flight window is held open until
        // B and C have demonstrably joined. transpilerHeavySource takes
        // 50–500 ms in babel which usually masks this race, but on a
        // saturated CI runner A can settle before later fireRequests
        // reach #transpileModuleDeduped — same shape as the error-path
        // flake; deterministic for the same reasons.
        //
        // signalAEntered fires from inside the gate hook, so the test
        // can wait on the actual hook-entry event rather than the
        // in-flight slot being set — the slot is installed BEFORE the
        // hook fires (there's a DB read + file read in between), so
        // polling inflight=1 doesn't prove A has reached the gate.
        let releaseGate: () => void = () => {};
        let gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        let signalAEntered: () => void = () => {};
        let aEntered = new Promise<void>((r) => {
          signalAEntered = r;
        });
        let hookEntries = 0;
        testRealm.__testOnlyDelayTranspile(() => {
          hookEntries += 1;
          signalAEntered();
          return gate;
        });

        // Hoist the pending* promises so the finally block can settle
        // them with Promise.allSettled before teardown — otherwise a
        // throw between fireRequest and the explicit await would leak
        // background requests into the next test's afterEach.
        let pendingA: ReturnType<typeof fireRequest> | undefined;
        let pendingB: ReturnType<typeof fireRequest> | undefined;
        let pendingC: ReturnType<typeof fireRequest> | undefined;
        let diag = createDiagLog('N concurrent same-path readers');
        diag.watch(assert);
        let passed = false;
        // The compile reads the module's stored bytes through the operation
        // core, and that read sits inside the region this dedup shares — so
        // what the join saves is a read as well as a babel run. Counting the
        // core's file opens is what would notice the read moving out from
        // under the dedup, where it would run once per joiner.
        let core = testRealm.operationCore;
        let openStoredFile = core.openStoredFile;
        let sourceReads = 0;
        core.openStoredFile = (localPath) => {
          if (localPath === modulePath) {
            sourceReads += 1;
            // The stack names the route that read the file, so a failed
            // read count says which reader was the extra one.
            diag.note('source-read', {
              sourceReads,
              stack: new Error().stack?.split('\n').slice(2, 14).join(' <- '),
            });
          }
          return openStoredFile(localPath);
        };
        try {
          let before = testRealm.__testOnlyGetTranspileCallCount();
          diag.note('start', { before });

          pendingA = fireRequest(modulePath);
          await aEntered;
          diag.note('A-entered-hook');

          pendingB = fireRequest(modulePath);
          pendingC = fireRequest(modulePath);
          await waitForJoinCount(2);
          diag.note('B-and-C-joined', { hookEntries });

          releaseGate();
          diag.note('gate-released');
          let responses = await Promise.all([pendingA, pendingB, pendingC]);
          diag.note('all-responded', {
            statuses: responses.map((r) => r.status),
          });
          let delta = testRealm.__testOnlyGetTranspileCallCount() - before;

          assert.deepEqual(
            responses.map((r) => r.status),
            [200, 200, 200],
            'all three concurrent same-path requests succeed',
          );
          assert.strictEqual(
            delta,
            1,
            'exactly one transpileJS call serviced three concurrent same-path readers',
          );
          assert.strictEqual(
            sourceReads,
            1,
            'and one read of the module, on behalf of the reader that started the compile',
          );
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            0,
            'in-flight slot released after the shared transpile settled',
          );
          passed = true;
        } finally {
          core.openStoredFile = openStoredFile;
          releaseGate();
          testRealm.__testOnlyDelayTranspile(undefined);
          await Promise.allSettled(
            [pendingA, pendingB, pendingC].filter(
              (p): p is ReturnType<typeof fireRequest> => p !== undefined,
            ),
          );
          if (diag.shouldDump(passed)) {
            diag.dump();
          }
        }
      });

      test('concurrent different-path readers each trigger their own transpile (no false coalesce)', async function (assert) {
        let pathA = 'dedup-a.gts';
        let pathB = 'dedup-b.gts';
        await writeModules({
          [pathA]: transpilerHeavySource,
          [pathB]: transpilerHeavySource,
        });
        testRealm.__testOnlyClearCaches();

        let before = testRealm.__testOnlyGetTranspileCallCount();
        let responses = await Promise.all([
          fireRequest(pathA),
          fireRequest(pathB),
        ]);
        let delta = testRealm.__testOnlyGetTranspileCallCount() - before;

        assert.deepEqual(
          responses.map((r) => r.status),
          [200, 200],
          'both different-path requests succeed',
        );
        assert.strictEqual(
          delta,
          2,
          'each distinct path triggers its own transpile — no cross-path false coalesce',
        );
      });

      test('in-flight entry survives an unrelated path’s invalidate', async function (assert) {
        let primaryPath = 'dedup-primary.gts';
        let unrelatedPath = 'dedup-unrelated.gts';
        await writeModules({
          [primaryPath]: transpilerHeavySource,
          [unrelatedPath]: transpilerHeavySource,
        });
        testRealm.__testOnlyClearCaches();

        // Park transpile at a gate so the inflight state is deterministic.
        let releaseGate: () => void = () => {};
        let gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        testRealm.__testOnlyDelayTranspile(() => gate);

        try {
          let before = testRealm.__testOnlyGetTranspileCallCount();
          let primaryInflight = fireRequest(primaryPath);
          await waitForInflight(1);
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            1,
            'primary path has an in-flight entry',
          );

          // Invalidate an unrelated path — should not affect primary's entry.
          testRealm.invalidateCache(unrelatedPath);
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            1,
            'unrelated invalidate did not drop the primary in-flight entry',
          );

          // Release primary so we can verify the end-state. A second
          // concurrent caller while the gate was held would have joined
          // primary's pending — covered by the "N concurrent same-path"
          // test above; here we just confirm primary's transpile
          // completes normally after the unrelated invalidate.
          releaseGate();
          await primaryInflight;
          let delta = testRealm.__testOnlyGetTranspileCallCount() - before;
          assert.strictEqual(
            delta,
            1,
            'primary transpiled once — unrelated invalidate did not force a redo',
          );
        } finally {
          testRealm.__testOnlyDelayTranspile(undefined);
        }
      });

      test('in-flight entry is dropped when its own path is invalidated; later caller starts a fresh transpile', async function (assert) {
        let modulePath = 'dedup-self-invalidate.gts';
        await writeModules({ [modulePath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        // Both transpiles will await the same gate — releasing it lets
        // both proceed and complete. The first transpile was orphaned
        // from the map by invalidateCache; the second installed a fresh
        // entry. Their .finally identity checks operate on their own
        // captured `pending` references, so both clean up correctly.
        let releaseGate: () => void = () => {};
        let gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        testRealm.__testOnlyDelayTranspile(() => gate);

        try {
          let before = testRealm.__testOnlyGetTranspileCallCount();
          let firstInflight = fireRequest(modulePath);
          await waitForInflight(1);

          // Invalidate the path — drops the in-flight entry from the
          // map. firstInflight's promise is still alive at the gate.
          testRealm.invalidateCache(modulePath);
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            0,
            'in-flight entry dropped by invalidateCache',
          );

          // A caller arriving after the invalidate must not join the
          // dropped pending; it should install a fresh entry.
          let secondInflight = fireRequest(modulePath);
          await waitForInflight(1);
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            1,
            'second caller installed its own fresh in-flight entry',
          );

          releaseGate();
          await firstInflight;
          await secondInflight;
          let delta = testRealm.__testOnlyGetTranspileCallCount() - before;
          assert.strictEqual(
            delta,
            2,
            'invalidate forced a second transpile — the dropped slot is not joined by post-invalidate callers',
          );
        } finally {
          testRealm.__testOnlyDelayTranspile(undefined);
        }
      });

      test('identity-checked cleanup: A in-flight + invalidate + B in-flight + A settles → B survives', async function (assert) {
        let modulePath = 'dedup-identity.gts';
        await writeModules({ [modulePath]: transpilerHeavySource });
        testRealm.__testOnlyClearCaches();

        // Independent gates per call so A and B can be released
        // separately. The hook routes by call index rather than a
        // mutable `currentGate` reference — `waitForInflight` only
        // confirms the in-flight slot is set, which happens BEFORE the
        // transpile hook fires, so A may still be racing toward the
        // hook when the test swaps the gate. Call-index routing plus
        // explicit hook-entry signals make the test order deterministic
        // under CI load.
        let releaseA: () => void = () => {};
        let gateA = new Promise<void>((r) => {
          releaseA = r;
        });
        let releaseB: () => void = () => {};
        let gateB = new Promise<void>((r) => {
          releaseB = r;
        });
        let signalAEntered: () => void = () => {};
        let aEntered = new Promise<void>((r) => {
          signalAEntered = r;
        });
        let signalBEntered: () => void = () => {};
        let bEntered = new Promise<void>((r) => {
          signalBEntered = r;
        });
        let hookCalls = 0;
        testRealm.__testOnlyDelayTranspile(() => {
          hookCalls += 1;
          if (hookCalls === 1) {
            signalAEntered();
            return gateA;
          }
          signalBEntered();
          return gateB;
        });

        try {
          let pendingA = fireRequest(modulePath);
          // Wait until A is actually parked at gateA — not just until
          // the in-flight slot is set. Otherwise the invalidate below
          // can race A's hook invocation.
          await aEntered;
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            1,
            'A installed its in-flight entry',
          );

          // Invalidate drops A from the map. A is still parked at gateA.
          testRealm.invalidateCache(modulePath);
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            0,
            'invalidate dropped A from the map',
          );

          let pendingB = fireRequest(modulePath);
          await bEntered;
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            1,
            'B installed a fresh in-flight entry after invalidate dropped A',
          );

          // Release A. Its .finally identity check: map has B's pending,
          // not A's — so it must NOT delete the slot.
          releaseA();
          await pendingA;
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            1,
            'B’s in-flight entry survives A’s settle (identity check held)',
          );

          // Release B. Its .finally identity check passes; slot cleaned up.
          releaseB();
          await pendingB;
          assert.strictEqual(
            testRealm.__testOnlyGetInFlightTranspileCount(),
            0,
            'B’s in-flight entry cleaned up after B settled',
          );
        } finally {
          testRealm.__testOnlyDelayTranspile(undefined);
        }
      });

      test('errored transpile is shared with concurrent waiters and the in-flight slot releases on rejection', async function (assert) {
        let modulePath = 'dedup-error.gts';
        // Syntactically invalid .gts source — transpileJS will throw.
        await writeModules({
          [modulePath]:
            'this is not a valid gts file <template>oops</template>',
        });
        testRealm.__testOnlyClearCaches();

        // Without a gate, transpileJS throws fast on invalid source — A
        // can settle and its identity-checked .finally can clear the
        // in-flight slot before B's HTTP request even reaches
        // #transpileModuleDeduped on a loaded CI runner, at which point
        // B installs its own pending and the "shared one transpile"
        // assertion observes deltaShared = 2 (one per request). Park A
        // at a gate so the in-flight overlap window is held open until
        // both callers have demonstrably reached the dedup site, then
        // release to let the rejection propagate to both.
        //
        // signalAEntered fires from inside the gate hook, NOT from
        // waitForInflight: the in-flight slot is set BEFORE the hook
        // fires (#transpileWithLayers reads the L2 cache row +
        // materializes the file ref in between), so polling inflight=1
        // doesn't prove A is actually parked at the gate. Without the
        // explicit signal, a slow DB read can let B's joinCount tick
        // before A's hook entry, and the later hookEntries === 1
        // assertion would observe 0.
        let releaseGate: () => void = () => {};
        let gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        let signalAEntered: () => void = () => {};
        let aEntered = new Promise<void>((r) => {
          signalAEntered = r;
        });
        let hookEntries = 0;
        testRealm.__testOnlyDelayTranspile(() => {
          hookEntries += 1;
          signalAEntered();
          return gate;
        });

        // Hoist pending promises so the finally block can settle them
        // with Promise.allSettled before the next test's afterEach
        // tears the realm down — otherwise a throw between fireRequest
        // and the explicit await leaks background HTTP requests across
        // the test boundary.
        let pendingA: ReturnType<typeof fireRequest> | undefined;
        let pendingB: ReturnType<typeof fireRequest> | undefined;
        let diag = createDiagLog('errored transpile shared');
        diag.watch(assert);
        let passed = false;
        try {
          let before = testRealm.__testOnlyGetTranspileCallCount();
          diag.note('start', { before });

          // Fire A but DON'T await — we need it parked at the gate so
          // B can race in.
          pendingA = fireRequest(modulePath);
          await aEntered;
          diag.note('A-entered-hook', { hookEntries });

          // Fire B. B's HTTP request travels through Express +
          // supertest until it reaches #transpileModuleDeduped, where
          // it should observe A's pending in #inFlightTranspiles and
          // take the `existing` branch — bumping joinCount to 1 —
          // instead of installing its own.
          pendingB = fireRequest(modulePath);
          await waitForJoinCount(1);
          diag.note('B-joined', { hookEntries });

          // Sanity: only A's hook fired. We awaited aEntered above and
          // hold releaseGate, so hookEntries can't be anything other
          // than 1 here — if it is, B bypassed the dedup, which is a
          // real bug worth surfacing.
          assert.strictEqual(
            hookEntries,
            1,
            'only A entered the transpile hook — B joined A’s pending',
          );

          // Release the gate. A's transpileJS throws on the invalid
          // source. Both pendingA and pendingB receive the same
          // rejection through the shared promise.
          releaseGate();
          diag.note('gate-released');
          let [resA, resB] = await Promise.all([pendingA, pendingB]);
          diag.note('both-responded', {
            statusA: resA.status,
            statusB: resB.status,
          });

          let deltaShared =
            testRealm.__testOnlyGetTranspileCallCount() - before;

          assert.strictEqual(
            resA.status,
            406,
            'first errored request returns a transpile-failed response',
          );
          assert.strictEqual(
            resB.status,
            406,
            'concurrent waiter shares the same error response',
          );
          assert.strictEqual(
            deltaShared,
            1,
            'concurrent waiters shared exactly one transpile attempt — the rejection propagates without a second babel pass',
          );

          // After both fail, the in-flight slot must release so a
          // fresh caller re-attempts transpile against current source.
          // Drop the gate hook so C runs unblocked (and so we don't
          // park forever on a stale gate Promise).
          testRealm.__testOnlyDelayTranspile(undefined);
          let resC = await fireRequest(modulePath);
          diag.note('C-responded', { statusC: resC.status });
          assert.strictEqual(resC.status, 406);
          let deltaAfter = testRealm.__testOnlyGetTranspileCallCount() - before;
          assert.strictEqual(
            deltaAfter,
            2,
            'subsequent caller triggers a fresh transpile attempt — error did not pin the in-flight slot',
          );

          passed = true;
        } finally {
          // Release the gate in case we threw before reaching the
          // explicit release (e.g. waitForJoinCount timed out), then
          // settle any background pending requests before this test's
          // afterEach tears the realm down — otherwise orphaned
          // requests would race teardown and leak into the next test.
          releaseGate();
          testRealm.__testOnlyDelayTranspile(undefined);
          await Promise.allSettled(
            [pendingA, pendingB].filter(
              (p): p is ReturnType<typeof fireRequest> => p !== undefined,
            ),
          );
          if (diag.shouldDump(passed)) {
            diag.dump();
          }
        }
      });
    },
  );

  // CS-11030: the L2 cross-process cache lives in module_transpile_cache.
  // A request that misses L1 (in-memory) writes the transpiled bytes to
  // L2 after babel finishes; a peer realm-server with its own in-memory
  // miss can read the row instead of re-running babel. Invalidation
  // paths drop the L2 row alongside L1. These tests exercise the read /
  // write / delete paths from one realm — the coordinator's two-instance
  // coalesce behavior is exercised by module-cache-coordination-test.ts
  // and reused via the shared MODULE_CACHE_POPULATED_CHANNEL.
  module(
    'Realm.#transpiledModuleCache L2 module_transpile_cache (DB-backed)',
    function (hooks) {
      let realmURL = new URL('http://127.0.0.1:4444/test/');
      let testRealm: Realm;
      let request: RealmRequest;
      let dbAdapter: PgAdapter;

      function onRealmSetup(args: {
        testRealm: Realm;
        testRealmHttpServer: Server;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
      }

      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          user: ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        onRealmSetup,
      });

      const transpilerHeavySource = `
        import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class L2Card extends CardDef {
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-l2><@fields.name/></div>
            </template>
          }
        }
      `;

      function authHeader() {
        return `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
      }

      // Count rows that are NOT tombstones — `body IS NULL` indicates a
      // tombstone left behind by invalidateCache or the bulk wipe, and
      // we want the test to reason about "is the L2 entry usable" not
      // "does any row exist for this path."
      async function countL2LiveRows(canonicalUrl: string): Promise<number> {
        let rows = (await query(dbAdapter, [
          'SELECT COUNT(*)::int AS n FROM module_transpile_cache WHERE realm_url =',
          param(realmURL.href),
          'AND canonical_path =',
          param(canonicalUrl),
          'AND body IS NOT NULL',
        ])) as { n: number }[];
        return rows[0]?.n ?? 0;
      }

      async function readL2Generation(
        canonicalUrl: string,
      ): Promise<number | undefined> {
        let rows = (await query(dbAdapter, [
          'SELECT generation FROM module_transpile_cache WHERE realm_url =',
          param(realmURL.href),
          'AND canonical_path =',
          param(canonicalUrl),
        ])) as { generation: string | number }[];
        if (!rows.length) {
          return undefined;
        }
        let g = rows[0].generation;
        return typeof g === 'string' ? Number(g) : g;
      }

      test('a fresh transpile populates module_transpile_cache', async function (assert) {
        let modulePath = 'l2-populate.gts';
        let canonicalUrl = new URL(modulePath, realmURL).href;

        await testRealm.write(modulePath, transpilerHeavySource);
        testRealm.__testOnlyClearCaches();
        // Best-effort bulk DELETE is fire-and-forget — give it a moment
        // to land before we count.
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(
          await countL2LiveRows(canonicalUrl),
          0,
          'precondition: L2 row absent after __testOnlyClearCaches',
        );

        let response = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());
        assert.strictEqual(response.status, 200);

        // L2 write is awaited inside #transpileWithLayers, so by the
        // time the response returns the row is already committed.
        assert.strictEqual(
          await countL2LiveRows(canonicalUrl),
          1,
          'L2 row written by the transpile completion path',
        );
      });

      test('L2 row serves a subsequent reader after L1 wipe (without re-transpile)', async function (assert) {
        let modulePath = 'l2-serve.gts';
        let canonicalUrl = new URL(modulePath, realmURL).href;
        let authHdr = authHeader();

        await testRealm.write(modulePath, transpilerHeavySource);
        testRealm.__testOnlyClearCaches();
        await new Promise((resolve) => setTimeout(resolve, 50));

        let first = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHdr);
        assert.strictEqual(first.status, 200);
        assert.strictEqual(
          await countL2LiveRows(canonicalUrl),
          1,
          'first request seeded L2',
        );

        let countBefore = testRealm.__testOnlyGetTranspileCallCount();

        // X-Boxel-Disable-Module-Cache bypasses L1 — both the read AND
        // the set are skipped — so the request goes through the
        // L2-aware #transpileWithLayers path. With the L2 row already
        // seeded from `first`, the second request should find the row
        // and return without invoking transpileJS again. This stands in
        // for the cross-process scenario where peer B's L1 is empty
        // because peer A produced the row.
        let second = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHdr)
          .set('X-Boxel-Disable-Module-Cache', 'true');
        assert.strictEqual(second.status, 200);
        let countAfter = testRealm.__testOnlyGetTranspileCallCount();
        assert.strictEqual(
          countAfter - countBefore,
          0,
          'second request was served from L2 — no new transpileJS call',
        );
      });

      test('invalidateCache tombstones the L2 row and bumps generation', async function (assert) {
        let modulePath = 'l2-invalidate.gts';
        let canonicalUrl = new URL(modulePath, realmURL).href;

        await testRealm.write(modulePath, transpilerHeavySource);
        testRealm.__testOnlyClearCaches();
        await new Promise((resolve) => setTimeout(resolve, 50));

        let response = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());
        assert.strictEqual(response.status, 200);
        assert.strictEqual(
          await countL2LiveRows(canonicalUrl),
          1,
          'L2 row seeded (live, non-tombstone)',
        );
        let preInvalidateGen = await readL2Generation(canonicalUrl);

        testRealm.invalidateCache(modulePath);
        // Tombstone is fire-and-forget — short wait to let it land.
        await new Promise((resolve) => setTimeout(resolve, 100));

        assert.strictEqual(
          await countL2LiveRows(canonicalUrl),
          0,
          'invalidateCache tombstoned the L2 row — body is NULL so readers miss',
        );
        let postInvalidateGen = await readL2Generation(canonicalUrl);
        assert.notStrictEqual(
          preInvalidateGen,
          undefined,
          'generation populated on the pre-invalidate row',
        );
        assert.notStrictEqual(
          postInvalidateGen,
          undefined,
          'generation populated on the post-invalidate tombstone row',
        );
        assert.ok(
          postInvalidateGen! > preInvalidateGen!,
          `invalidateCache bumped generation from ${preInvalidateGen} to ${postInvalidateGen} — concurrent in-flight writers with the captured pre-invalidate gen will be rejected by the OCC WHERE clause`,
        );
      });

      test('in-flight transpile that completes after invalidate cannot resurrect the L2 row (OCC guard)', async function (assert) {
        // Direct exercise of the L2 OCC WHERE clause. We simulate an
        // in-flight transpile that captured a pre-invalidate generation,
        // race an invalidate that tombstones-and-bumps the row, then
        // attempt the writer's UPSERT with the captured value. The
        // WHERE module_transpile_cache.generation <= captured must
        // reject the UPSERT — otherwise a stale transpile would
        // resurrect the row.
        //
        // Assertions are gen-delta based rather than absolute: realm
        // setup + write + __testOnlyClearCaches each fire their own
        // tombstone-and-bump on this path, so the row's starting gen is
        // unpredictable. What matters is that the explicit tombstone
        // here bumps it once, and the stale write that follows leaves
        // it unchanged.
        let modulePath = 'l2-occ-guard.gts';
        let canonicalUrl = new URL(modulePath, realmURL).href;
        await testRealm.write(modulePath, transpilerHeavySource);
        testRealm.__testOnlyClearCaches();
        await new Promise((resolve) => setTimeout(resolve, 50));

        let preTombstoneGen = (await readL2Generation(canonicalUrl)) ?? 0;
        // Tombstone-and-bump (mimics what invalidateCache does post-
        // capture).
        await query(dbAdapter, [
          'INSERT INTO module_transpile_cache',
          '(realm_url, canonical_path, body, headers, dependency_keys, generation, created_at)',
          'VALUES (',
          param(realmURL.href),
          ',',
          param(canonicalUrl),
          ',',
          'NULL, NULL, NULL, 1,',
          param(Date.now()),
          ') ON CONFLICT (realm_url, canonical_path) DO UPDATE SET',
          'body = NULL, headers = NULL, dependency_keys = NULL,',
          'generation = module_transpile_cache.generation + 1,',
          'created_at = EXCLUDED.created_at',
        ]);
        let postTombstoneGen = await readL2Generation(canonicalUrl);
        assert.notStrictEqual(
          postTombstoneGen,
          undefined,
          'tombstone row carries a generation value',
        );
        assert.ok(
          postTombstoneGen! > preTombstoneGen,
          `tombstone bumped generation (${preTombstoneGen} → ${postTombstoneGen})`,
        );

        // Stale write attempt: captures generation 0 (the pre-invalidate
        // value), tries to UPSERT body. The WHERE clause must reject.
        await query(dbAdapter, [
          'INSERT INTO module_transpile_cache',
          '(realm_url, canonical_path, body, headers, dependency_keys, generation, created_at)',
          'VALUES (',
          param(realmURL.href),
          ',',
          param(canonicalUrl),
          ',',
          param('STALE BODY BYTES'),
          ',',
          param('{}'),
          '::jsonb,',
          param('[]'),
          '::jsonb,',
          param(0),
          ',',
          param(Date.now()),
          ') ON CONFLICT (realm_url, canonical_path) DO UPDATE SET',
          'body = EXCLUDED.body, headers = EXCLUDED.headers,',
          'dependency_keys = EXCLUDED.dependency_keys,',
          'generation = EXCLUDED.generation, created_at = EXCLUDED.created_at',
          'WHERE module_transpile_cache.generation <= EXCLUDED.generation',
        ]);

        assert.strictEqual(
          await countL2LiveRows(canonicalUrl),
          0,
          'stale write rejected by OCC WHERE clause — row remains a tombstone',
        );

        let finalGen = await readL2Generation(canonicalUrl);
        assert.strictEqual(
          finalGen,
          postTombstoneGen,
          'generation unchanged after the rejected stale write — OCC WHERE clause held',
        );
      });
    },
  );

  // CS-11030 two-instance integration coverage. The single-realm tests
  // above prove the row is written / read / tombstoned correctly through
  // one Realm's plumbing; these tests prove that two peer Realms — each
  // with its own ModuleCacheCoordinator, both pointing at the same
  // realm_url + pg — actually coalesce on babel through the L2 row and
  // the advisory-lock + NOTIFY channel. Mirrors the
  // CachingDefinitionLookup two-instance test in
  // module-cache-coordination-test.ts but exercises the transpile flow.
  module(
    'Realm.#transpiledModuleCache L2 cross-instance coalesce',
    function (hooks) {
      let dbAdapter: PgAdapter;
      let publisher: import('@cardstack/runtime-common').QueuePublisher;
      let runner: import('@cardstack/runtime-common').QueueRunner;
      setupDB(hooks, {
        beforeEach: async (adapter, pub, run) => {
          dbAdapter = adapter;
          publisher = pub;
          runner = run;
        },
      });

      const peerRealmURL = 'http://127.0.0.1:5555/peer/';
      const peerCardSource = `
        import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class PeerCard extends CardDef {
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-peer><@fields.name/></div>
            </template>
          }
        }
      `;

      async function buildPeerRealm(args: {
        dir: string;
        coordinator: ModuleCacheCoordinator;
        transpilerIdentity?: string;
      }): Promise<Realm> {
        let virtualNetwork = createVirtualNetwork();
        let prerenderer = await getTestPrerenderer();
        let definitionLookup = new CachingDefinitionLookup(
          dbAdapter,
          prerenderer,
          virtualNetwork,
          testCreatePrerenderAuth,
        );
        let { realm } = await createRealm({
          dir: args.dir,
          definitionLookup,
          realmURL: peerRealmURL,
          permissions: { '*': ['read', 'write'] },
          virtualNetwork,
          publisher,
          runner,
          dbAdapter,
          transpileCoordinator: args.coordinator,
          transpilerIdentity: args.transpilerIdentity,
        });
        return realm;
      }

      async function setupTwoPeers(
        transpilerIdentities: { a?: string; b?: string } = {},
      ): Promise<{
        realmA: Realm;
        realmB: Realm;
        coordA: ModuleCacheCoordinator;
        coordB: ModuleCacheCoordinator;
        cardPath: string;
        canonicalUrl: string;
      }> {
        let tmp = dirSync();
        let testRealmDir = join(tmp.name, 'peer-realm');
        ensureDirSync(testRealmDir);
        // Minimal RealmConfig card so the Realm bootstraps a name; the
        // test only ever asks for module GETs.
        writeJSONSync(join(testRealmDir, 'realm.json'), {
          data: {
            type: 'card',
            attributes: { cardInfo: { name: 'Peer Realm' } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/realm-config',
                name: 'RealmConfig',
              },
            },
          },
        });
        let cardPath = 'peer-card.gts';
        writeFileSync(join(testRealmDir, cardPath), peerCardSource);

        let coordA = new ModuleCacheCoordinator({ dbAdapter });
        await coordA.start();
        let coordB = new ModuleCacheCoordinator({ dbAdapter });
        await coordB.start();
        // Give both coordinators a moment to issue their LISTEN before
        // the test fires NOTIFY traffic — matches the 100ms pause in
        // module-cache-coordination-test.ts.
        await new Promise((resolve) => setTimeout(resolve, 100));

        let realmA = await buildPeerRealm({
          dir: testRealmDir,
          coordinator: coordA,
          transpilerIdentity: transpilerIdentities.a,
        });
        let realmB = await buildPeerRealm({
          dir: testRealmDir,
          coordinator: coordB,
          transpilerIdentity: transpilerIdentities.b,
        });

        // Drop anything either realm filled during construction so the
        // test's request is the only thing that can drive the counter.
        realmA.__testOnlyClearCaches();
        realmB.__testOnlyClearCaches();
        // __testOnlyClearCaches fire-and-forgets the L2 bulk wipe; wait
        // for it to land before reads.
        await new Promise((resolve) => setTimeout(resolve, 50));

        let canonicalUrl = new URL(cardPath, peerRealmURL).href;
        return { realmA, realmB, coordA, coordB, cardPath, canonicalUrl };
      }

      function moduleRequest(realm: Realm, cardPath: string): Request {
        return new Request(new URL(cardPath, peerRealmURL).href, {
          method: 'GET',
          headers: {
            Accept: SupportedMimeType.All,
            Authorization: `Bearer ${createJWT(realm, 'user', ['read'])}`,
          },
        });
      }

      test('L2 row written by peer A is served from L2 by peer B without re-running babel', async function (assert) {
        let { realmA, realmB, coordA, coordB, cardPath } =
          await setupTwoPeers();
        try {
          let respA = await realmA.handle(moduleRequest(realmA, cardPath));
          assert.strictEqual(respA?.status, 200, 'peer A served the module');
          assert.strictEqual(
            realmA.__testOnlyGetTranspileCallCount(),
            1,
            'peer A ran babel exactly once',
          );

          let bCountBefore = realmB.__testOnlyGetTranspileCallCount();
          let respB = await realmB.handle(moduleRequest(realmB, cardPath));
          assert.strictEqual(respB?.status, 200, 'peer B served the module');
          assert.strictEqual(
            realmB.__testOnlyGetTranspileCallCount() - bCountBefore,
            0,
            'peer B served from the L2 row peer A wrote — no babel ran on peer B',
          );
        } finally {
          await coordA.shutDown();
          await coordB.shutDown();
        }
      });

      // A rolling deploy that upgrades a transpiler package runs peers of both
      // installations against one shared cache until the old ones stop.
      test('a peer under other transpiler packages compiles over the L2 row a peer wrote, rather than serving it', async function (assert) {
        let { realmA, realmB, coordA, coordB, cardPath } = await setupTwoPeers({
          a: 'old-packages',
          b: 'new-packages',
        });
        try {
          let respA = await realmA.handle(moduleRequest(realmA, cardPath));
          assert.strictEqual(respA?.status, 200, 'peer A served the module');

          let respB = await realmB.handle(moduleRequest(realmB, cardPath));
          assert.strictEqual(respB?.status, 200, 'peer B served the module');
          assert.strictEqual(
            realmB.__testOnlyGetTranspileCallCount(),
            1,
            "peer B compiled the module, after its recheck under the lock rejected peer A's row",
          );
          assert.notStrictEqual(
            respB?.headers.get('etag'),
            respA?.headers.get('etag'),
            'under a validator of its own',
          );
        } finally {
          await coordA.shutDown();
          await coordB.shutDown();
        }
      });

      test('a peer that waits on a peer under other transpiler packages compiles for itself when the wait ends', async function (assert) {
        let { realmA, realmB, coordA, coordB, cardPath } = await setupTwoPeers({
          a: 'old-packages',
          b: 'new-packages',
        });
        try {
          // As in the coalesce test below: A takes the lock and parks inside
          // its compile, and B finds the lock held and waits for A's NOTIFY.
          let releaseGate!: () => void;
          let gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          realmA.__testOnlyDelayTranspile(() => gate);
          realmB.__testOnlyDelayTranspile(() => gate);

          let pA = realmA.handle(moduleRequest(realmA, cardPath));
          await new Promise((resolve) => setTimeout(resolve, 100));
          let pB = realmB.handle(moduleRequest(realmB, cardPath));
          await new Promise((resolve) => setTimeout(resolve, 100));

          releaseGate();
          let [respA, respB] = await Promise.all([pA, pB]);
          assert.strictEqual(respA?.status, 200, 'peer A served 200');
          assert.strictEqual(respB?.status, 200, 'peer B served 200');
          assert.strictEqual(
            realmA.__testOnlyGetTranspileCallCount(),
            1,
            'peer A, the winner, compiled the module',
          );
          assert.strictEqual(
            realmB.__testOnlyGetTranspileCallCount(),
            1,
            'peer B rejected the row peer A wrote under its packages, and compiled the module too',
          );
          assert.notStrictEqual(
            respB?.headers.get('etag'),
            respA?.headers.get('etag'),
            'each under a validator of its own',
          );
        } finally {
          realmA.__testOnlyDelayTranspile(undefined);
          realmB.__testOnlyDelayTranspile(undefined);
          await coordA.shutDown();
          await coordB.shutDown();
        }
      });

      test('two peers concurrently transpiling the same path coalesce through the coordinator: exactly one babel call across both', async function (assert) {
        let { realmA, realmB, coordA, coordB, cardPath } =
          await setupTwoPeers();
        try {
          // Gate babel on both realms so whichever one wins the
          // advisory lock parks inside transpileJS, holding the lock
          // open. The loser's tryAcquireAndRun returns acquired:false
          // BEFORE the runner fn is invoked, so the loser never reaches
          // the delay — only the winner waits on the gate.
          let releaseGate!: () => void;
          let gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          realmA.__testOnlyDelayTranspile(() => gate);
          realmB.__testOnlyDelayTranspile(() => gate);

          // Stagger A → B by 100ms so A reliably takes the pg advisory
          // lock first; B then contends and observes acquired:false.
          // Mirrors the staggered start in the CachingDefinitionLookup
          // two-instance test.
          let pA = realmA.handle(moduleRequest(realmA, cardPath));
          await new Promise((resolve) => setTimeout(resolve, 100));
          let pB = realmB.handle(moduleRequest(realmB, cardPath));
          await new Promise((resolve) => setTimeout(resolve, 100));

          // At this point: A is parked inside materializeAndTranspile
          // awaiting the gate (transpile counter hasn't bumped yet —
          // the delay hook runs before the count). B has observed
          // acquired:false and is parked on waitForKey waiting for the
          // NOTIFY A will emit when its tx commits.
          releaseGate();
          let [respA, respB] = await Promise.all([pA, pB]);
          assert.strictEqual(respA?.status, 200, 'peer A served 200');
          assert.strictEqual(respB?.status, 200, 'peer B served 200');

          let aTotal = realmA.__testOnlyGetTranspileCallCount();
          let bTotal = realmB.__testOnlyGetTranspileCallCount();
          assert.strictEqual(
            aTotal + bTotal,
            1,
            'exactly one babel call across both peers — the L2 winner wrote and the loser read',
          );
        } finally {
          realmA.__testOnlyDelayTranspile(undefined);
          realmB.__testOnlyDelayTranspile(undefined);
          await coordA.shutDown();
          await coordB.shutDown();
        }
      });
    },
  );

  // A module_transpile_cache row outlives the process that wrote it, so a
  // realm that comes back up finds every row its last run left. Mounted
  // without a boot index, as the realm-server test stack mounts the dev realm
  // server's realms (base, catalog and the rest), it clears none of them on
  // the way up, and nothing was watching the files
  // while it was down. Whether a row compiled from a file's earlier content is
  // served then rests on the read alone, which checks the row against the file
  // as it stands. The same read decides a row another checkout wrote for the
  // same path against a shared database.
  module(
    'Realm.#transpiledModuleCache L2 rows from an earlier run',
    function (hooks) {
      let dbAdapter: PgAdapter;
      let publisher: import('@cardstack/runtime-common').QueuePublisher;
      let runner: import('@cardstack/runtime-common').QueueRunner;
      setupDB(hooks, {
        beforeEach: async (adapter, pub, run) => {
          dbAdapter = adapter;
          publisher = pub;
          runner = run;
        },
      });

      const earlierRunRealmURL = 'http://127.0.0.1:5556/earlier-run/';
      const modulePath = 'earlier-run-card.gts';
      const canonicalUrl = new URL(modulePath, earlierRunRealmURL).href;

      function cardSource(className: string) {
        return `
        import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class ${className} extends CardDef {
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-earlier-run><@fields.name/></div>
            </template>
          }
        }
      `;
      }

      // The module serve never reaches a definition lookup, so nothing here
      // should call its prerenderer; one that throws says so if something does.
      const unusedPrerenderer: Prerenderer = {
        async prerenderModule() {
          throw new Error('prerenderModule not used in this test');
        },
        async prerenderVisit() {
          throw new Error('prerenderVisit not used in this test');
        },
        async runCommand() {
          throw new Error('runCommand not used in this test');
        },
      };

      function realmDirHolding(className: string): string {
        let dir = join(dirSync().name, 'earlier-run-realm');
        ensureDirSync(dir);
        writeJSONSync(join(dir, 'realm.json'), {
          data: {
            type: 'card',
            attributes: { cardInfo: { name: 'Earlier Run Realm' } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/realm-config',
                name: 'RealmConfig',
              },
            },
          },
        });
        writeFileSync(join(dir, modulePath), cardSource(className));
        return dir;
      }

      // Started with no boot index and no file watcher, so between one run and
      // the next nothing reaches the shared cache but the reads themselves.
      async function mountRealm(
        dir: string,
        transpilerIdentity?: string,
      ): Promise<Realm> {
        let virtualNetwork = createVirtualNetwork();
        let definitionLookup = new CachingDefinitionLookup(
          dbAdapter,
          unusedPrerenderer,
          virtualNetwork,
          testCreatePrerenderAuth,
        );
        let { realm } = await createRealm({
          dir,
          definitionLookup,
          realmURL: earlierRunRealmURL,
          permissions: { '*': ['read'] },
          virtualNetwork,
          publisher,
          runner,
          dbAdapter,
          skipBootIndex: true,
          transpilerIdentity,
        });
        await realm.start();
        return realm;
      }

      async function getModule(
        realm: Realm,
        headers: Record<string, string> = {},
      ): Promise<{ status: number; etag: string | null; body: string }> {
        let response = await realm.handle(
          new Request(canonicalUrl, {
            headers: { Accept: SupportedMimeType.All, ...headers },
          }),
        );
        if (!response) {
          throw new Error(`${canonicalUrl} was not handled by the realm`);
        }
        return {
          status: response.status,
          etag: response.headers.get('etag'),
          body: await response.text(),
        };
      }

      async function sharedCacheBody(): Promise<string | null | undefined> {
        let rows = (await query(dbAdapter, [
          'SELECT body FROM module_transpile_cache WHERE realm_url =',
          param(earlierRunRealmURL),
          'AND canonical_path =',
          param(canonicalUrl),
        ])) as { body: string | null }[];
        return rows[0]?.body;
      }

      test('a module rewritten while its realm was down is compiled afresh when the realm comes back', async function (assert) {
        let dir = realmDirHolding('BeforeRestart');
        let earlierRun = await mountRealm(dir);
        let first = await getModule(earlierRun);
        assert.strictEqual(
          first.status,
          200,
          'the earlier run served the module',
        );
        assert.true(
          first.body.includes('BeforeRestart'),
          'compiled from what was on disk',
        );
        assert.true(
          (await sharedCacheBody())?.includes('BeforeRestart'),
          'and left that compile in the shared cache',
        );

        writeFileSync(join(dir, modulePath), cardSource('AfterRestart'));

        let laterRun = await mountRealm(dir);
        assert.true(
          (await sharedCacheBody())?.includes('BeforeRestart'),
          "coming back up leaves the earlier run's compile in the shared cache",
        );

        // The later run's first request is the one a client holding the
        // earlier compile makes, such as a prerender tab revalidating what it
        // imported: a conditional GET carrying the earlier run's validator. It
        // reaches the validator built from the file and then the shared cache,
        // with nothing in memory in front of either.
        if (!first.etag) {
          throw new Error('the earlier run served the module without an etag');
        }
        let revalidated = await getModule(laterRun, {
          'If-None-Match': first.etag,
        });
        assert.strictEqual(
          revalidated.status,
          200,
          "a client revalidating the earlier run's compile is sent a module",
        );
        assert.true(
          revalidated.body.includes('AfterRestart'),
          'compiled from the file as it now stands',
        );
        assert.false(
          revalidated.body.includes('BeforeRestart'),
          'rather than the compile the earlier run left',
        );
        assert.notStrictEqual(
          revalidated.etag,
          first.etag,
          'under the validator of the version it compiled',
        );
        assert.strictEqual(
          laterRun.__testOnlyGetTranspileCallCount(),
          1,
          'by compiling the file',
        );
        assert.true(
          (await sharedCacheBody())?.includes('AfterRestart'),
          'and the shared cache now holds that compile',
        );
      });

      test('a module compiled under other transpiler packages is compiled again when the realm comes back', async function (assert) {
        let dir = realmDirHolding('Unchanged');
        let earlierRun = await mountRealm(dir, 'packages-before');
        let first = await getModule(earlierRun);
        assert.strictEqual(
          first.status,
          200,
          'the earlier run served the module',
        );
        assert.true(
          (await sharedCacheBody())?.includes('Unchanged'),
          'and left its compile in the shared cache',
        );
        if (!first.etag) {
          throw new Error('the earlier run served the module without an etag');
        }

        // The file is the same; only the packages that compile it changed, as
        // a deploy that upgrades one of them changes them.
        let laterRun = await mountRealm(dir, 'packages-after');
        let revalidated = await getModule(laterRun, {
          'If-None-Match': first.etag,
        });
        assert.strictEqual(
          revalidated.status,
          200,
          "a client revalidating the earlier run's compile is sent a module",
        );
        assert.notStrictEqual(
          revalidated.etag,
          first.etag,
          'under a validator of its own',
        );
        assert.strictEqual(
          laterRun.__testOnlyGetTranspileCallCount(),
          1,
          "compiled again, rather than read from the earlier run's row",
        );

        let again = await getModule(laterRun, {
          'If-None-Match': revalidated.etag!,
        });
        assert.strictEqual(
          again.status,
          304,
          'and the new validator holds while the packages stay the same',
        );
      });

      test('a module compiled under the same transpiler packages is served from the shared cache when the realm comes back', async function (assert) {
        let dir = realmDirHolding('Unchanged');
        let earlierRun = await mountRealm(dir, 'same-packages');
        let first = await getModule(earlierRun);
        assert.strictEqual(
          first.status,
          200,
          'the earlier run served the module',
        );

        let laterRun = await mountRealm(dir, 'same-packages');
        let served = await getModule(laterRun);
        assert.strictEqual(
          served.status,
          200,
          'the later run served the module',
        );
        assert.strictEqual(
          served.etag,
          first.etag,
          'under the validator the earlier run gave it',
        );
        assert.strictEqual(served.body, first.body, 'with the same compile');
        assert.strictEqual(
          laterRun.__testOnlyGetTranspileCallCount(),
          0,
          "read from the earlier run's row, with no compile",
        );
      });

      test('a row another checkout wrote for the same path is not served for different content', async function (assert) {
        let checkoutA = await mountRealm(realmDirHolding('CheckoutA'));
        let checkoutB = await mountRealm(realmDirHolding('CheckoutB'));

        let fromA = await getModule(checkoutA);
        assert.true(
          fromA.body.includes('CheckoutA'),
          "the first checkout serves its own file's compile",
        );
        assert.true(
          (await sharedCacheBody())?.includes('CheckoutA'),
          'and leaves it in the shared cache',
        );

        let fromB = await getModule(checkoutB);
        assert.true(
          fromB.body.includes('CheckoutB'),
          "the second checkout serves its own file's compile",
        );
        assert.false(
          fromB.body.includes('CheckoutA'),
          'rather than the row the first checkout left',
        );
        assert.strictEqual(
          checkoutB.__testOnlyGetTranspileCallCount(),
          1,
          'by compiling its file',
        );
      });

      // What a from-scratch index, a publish and a bootstrap realm's boot each
      // end with, on every replica.
      test('a bulk clear keeps the shared cache when the validator names the transpiler packages', async function (assert) {
        let realm = await mountRealm(realmDirHolding('Kept'), 'packages');
        let first = await getModule(realm);
        assert.strictEqual(first.status, 200, 'the realm served the module');

        realm.clearLocalSourceCaches();
        // A tombstone would be sent without being awaited; give one time to
        // land before looking.
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.true(
          (await sharedCacheBody())?.includes('Kept'),
          'the compile is still in the shared cache',
        );

        let served = await getModule(realm);
        assert.strictEqual(
          served.etag,
          first.etag,
          'the module is served under the same validator',
        );
        assert.strictEqual(
          realm.__testOnlyGetTranspileCallCount(),
          1,
          'from the shared cache, with no second compile',
        );
      });

      test('a module rewritten before a bulk clear is compiled again though the shared cache keeps its row', async function (assert) {
        let dir = realmDirHolding('BeforeClear');
        let realm = await mountRealm(dir, 'packages');
        let first = await getModule(realm);
        assert.true(
          first.body.includes('BeforeClear'),
          'the realm served the compile of the file',
        );

        // Written past the realm, as a publish swaps a realm's files.
        writeFileSync(join(dir, modulePath), cardSource('AfterClear'));
        realm.clearLocalSourceCaches();

        let served = await getModule(realm);
        assert.true(
          served.body.includes('AfterClear'),
          'the file as it now stands is served',
        );
        assert.false(
          served.body.includes('BeforeClear'),
          'not the row the shared cache kept',
        );
        assert.notStrictEqual(served.etag, first.etag, 'under a new validator');
        assert.strictEqual(
          realm.__testOnlyGetTranspileCallCount(),
          2,
          'by compiling the file again',
        );
      });

      test('a bulk clear empties the shared cache when the validator does not name the transpiler packages', async function (assert) {
        let realm = await mountRealm(realmDirHolding('Dropped'));
        await getModule(realm);
        assert.true(
          (await sharedCacheBody())?.includes('Dropped'),
          'precondition: the compile is in the shared cache',
        );

        realm.clearLocalSourceCaches();
        let started = Date.now();
        let body = await sharedCacheBody();
        while (body && Date.now() - started <= 5000) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          body = await sharedCacheBody();
        }
        assert.notOk(
          body,
          'the row is tombstoned, since a compile by other packages would match',
        );
      });
    },
  );

  // CS-11182: a from-scratch reindex must tombstone every
  // module_transpile_cache row for the realm so the next reader misses
  // L2 and re-transpiles. The post-completion chain in
  // Realm.startReindex used to await clearRealmDefinitions before
  // dropping the L2 rows — a throw in clearRealmDefinitions short-
  // circuited the rest of the callback and left rows live with their
  // pre-reindex bodies, so clients kept being served stale transpiles.
  // These tests pin both the happy-path tombstone and the failure-
  // isolation: a broken clearRealmDefinitions must not block the L2
  // wipe.
  module(
    'Realm.reindex L2 module_transpile_cache tombstone (CS-11182)',
    function (hooks) {
      let realmURL = new URL('http://127.0.0.1:4444/test/');
      let testRealm: Realm;
      let request: RealmRequest;
      let dbAdapter: PgAdapter;

      function onRealmSetup(args: {
        testRealm: Realm;
        testRealmHttpServer: Server;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
      }

      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          user: ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        onRealmSetup,
      });

      hooks.afterEach(function () {
        sinon.restore();
      });

      const reindexSource = `
        import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class ReindexCard extends CardDef {
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-reindex><@fields.name/></div>
            </template>
          }
        }
      `;

      function authHeader() {
        return `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
      }

      async function countLiveRowsForRealm(): Promise<number> {
        let rows = (await query(dbAdapter, [
          'SELECT COUNT(*)::int AS n FROM module_transpile_cache WHERE realm_url =',
          param(realmURL.href),
          'AND body IS NOT NULL',
        ])) as { n: number }[];
        return rows[0]?.n ?? 0;
      }

      async function seedL2Row(modulePath: string): Promise<void> {
        await testRealm.write(modulePath, reindexSource);
        let response = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());
        if (response.status !== 200) {
          throw new Error(
            `seedL2Row: expected 200 for /${modulePath}, got ${response.status}`,
          );
        }
      }

      // `#dropAllTranspiledModuleCacheEntries` fires the L2 bulk DELETE as
      // a fire-and-forget — the .then chain doesn't await it. Poll briefly
      // so the assertion isn't racing the UPDATE landing on slower CI
      // machines.
      async function waitForZeroLiveRows(timeoutMs = 5000): Promise<number> {
        let started = Date.now();
        let n = await countLiveRowsForRealm();
        while (n > 0 && Date.now() - started <= timeoutMs) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          n = await countLiveRowsForRealm();
        }
        return n;
      }

      test('reindex tombstones live L2 rows for the realm', async function (assert) {
        await seedL2Row('reindex-happy.gts');
        assert.ok(
          (await countLiveRowsForRealm()) >= 1,
          'precondition: at least one live L2 row for the realm',
        );

        await testRealm.reindex();

        assert.strictEqual(
          await waitForZeroLiveRows(),
          0,
          'reindex tombstoned every live L2 row for the realm',
        );
      });

      test('reindex still tombstones L2 rows when clearRealmDefinitions throws', async function (assert) {
        // Reproduce the staging failure mode: a throw inside the
        // post-completion .then's first awaited step used to short-
        // circuit the rest of the callback, leaving the L2 rows live.
        // The fix wraps each step in its own try/catch so a
        // clearRealmDefinitions failure surfaces as a log line but
        // does not block the bulk tombstone.
        await seedL2Row('reindex-isolated.gts');
        assert.ok(
          (await countLiveRowsForRealm()) >= 1,
          'precondition: at least one live L2 row for the realm',
        );

        let stub = sinon
          .stub(CachingDefinitionLookup.prototype, 'clearRealmDefinitions')
          .rejects(new Error('synthetic clearRealmDefinitions failure'));

        try {
          await testRealm.reindex();
        } finally {
          stub.restore();
        }

        assert.strictEqual(
          await waitForZeroLiveRows(),
          0,
          'bulk L2 tombstone ran even though clearRealmDefinitions threw',
        );
      });
    },
  );

  // CS-11182 follow-up: the original fix only fired the L2 bulk
  // tombstone from `Realm.startReindex`'s post-completion `.then`, which
  // only covers `POST <realm>/_full-reindex` / `POST <realm>/_reindex`.
  // Production reindexes triggered via the operator-action endpoints
  // (`/_grafana-reindex`, `/_grafana-full-reindex`, `/_post-deployment`)
  // and the publish-realm flow (`Realm.fullIndex`) all bypass
  // `startReindex` and so left the L2 row live with pre-reindex bytes.
  // The wider fix emits `notifyAllFileChanges(dbAdapter, realmURL)` from
  // the worker side of the `from-scratch-index` task — every replica's
  // `realm_file_changes` wildcard listener then drops L1 and fires the
  // L2 bulk tombstone. This test exercises the bypass path
  // (`realmIndexUpdater.fullIndex`, which never wires up the
  // `startReindex` callback) and pins the new cross-replica behavior.
  module(
    'Worker-side notify covers reindexes that bypass Realm.startReindex (CS-11182)',
    function (hooks) {
      let realmURL = new URL('http://127.0.0.1:4444/test/');
      let testRealm: Realm;
      let request: RealmRequest;
      let dbAdapter: PgAdapter;
      let listener: RealmFileChangesListener | undefined;

      function onRealmSetup(args: {
        testRealm: Realm;
        testRealmHttpServer: Server;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
      }

      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          user: ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        onRealmSetup,
      });

      hooks.beforeEach(async function () {
        // Production wires `RealmFileChangesListener` up in `main.ts`; the
        // permissioned-realm test fixture doesn't, so set up the equivalent
        // here. Without it, the worker's NOTIFY would fire into the void
        // and no replica would receive the wildcard wipe — the test
        // would erroneously pass on the listener side regardless of the
        // worker-side emit.
        listener = new RealmFileChangesListener({
          dbAdapter,
          lookupMountedRealm: (url) =>
            url === realmURL.href ? testRealm : undefined,
          listMountedRealms: () => [],
        });
        await listener.start();
      });

      hooks.afterEach(async function () {
        await listener?.shutDown();
        listener = undefined;
      });

      const reindexSource = `
        import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class WorkerNotifyCard extends CardDef {
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-worker-notify><@fields.name/></div>
            </template>
          }
        }
      `;

      function authHeader() {
        return `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
      }

      async function countLiveRowsForRealm(): Promise<number> {
        let rows = (await query(dbAdapter, [
          'SELECT COUNT(*)::int AS n FROM module_transpile_cache WHERE realm_url =',
          param(realmURL.href),
          'AND body IS NOT NULL',
        ])) as { n: number }[];
        return rows[0]?.n ?? 0;
      }

      async function seedL2Row(modulePath: string): Promise<void> {
        await testRealm.write(modulePath, reindexSource);
        let response = await request
          .get(`/${modulePath}`)
          .set('Accept', SupportedMimeType.All)
          .set('Authorization', authHeader());
        if (response.status !== 200) {
          throw new Error(
            `seedL2Row: expected 200 for /${modulePath}, got ${response.status}`,
          );
        }
      }

      async function waitForZeroLiveRows(timeoutMs = 5000): Promise<number> {
        // The worker emits NOTIFY synchronously after batch.done(); the
        // listener's clearLocalSourceCaches fires-and-forgets the L2 bulk
        // tombstone. Both legs settle quickly but neither is on the
        // job.done critical path. Poll briefly so the assertion isn't
        // racing the tombstone landing.
        let started = Date.now();
        let n = await countLiveRowsForRealm();
        while (n > 0 && Date.now() - started <= timeoutMs) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          n = await countLiveRowsForRealm();
        }
        return n;
      }

      test('realmIndexUpdater.fullIndex (no startReindex .then wired up) still tombstones L2 rows via the worker-side NOTIFY', async function (assert) {
        await seedL2Row('worker-notify.gts');
        assert.ok(
          (await countLiveRowsForRealm()) >= 1,
          'precondition: at least one live L2 row before reindex',
        );

        // Bypass `Realm.startReindex` (which DOES wire up the cache-drop
        // .then per the original CS-11182 fix) and go straight through
        // `RealmIndexUpdater.fullIndex`. This mirrors the production
        // bypass paths (`handle-reindex.ts:reindex`, the `full-reindex`
        // queue task, `Realm.fullIndex`) — none of them touch the
        // `startReindex` chain. With only the original fix in place this
        // assertion would fail; the worker-side `notifyAllFileChanges`
        // is what makes it pass.
        await testRealm.realmIndexUpdater.fullIndex(userInitiatedPriority);

        assert.strictEqual(
          await waitForZeroLiveRows(),
          0,
          'L2 rows tombstoned by the worker-side NOTIFY even though startReindex never ran',
        );
      });

      test('realmIndexUpdater.fullIndex emits realm_index_updated so index-derived caches drop on every replica', async function (assert) {
        let originalNotify = dbAdapter.notify.bind(dbAdapter);
        let notifyStub = sinon
          .stub(dbAdapter, 'notify')
          .callsFake((channel, payload) => originalNotify(channel, payload));

        try {
          // Bypass `Realm.startReindex` (whose .then never clears the
          // index-derived caches anyway) and go straight through
          // `RealmIndexUpdater.fullIndex`, mirroring the production bypass
          // paths. The worker-side emit is the only thing that drops
          // `#cachedRealmInfo` / `#cachedHostRoutingMap` / `#inFlightSearch`
          // on every mounted replica after a from-scratch swap.
          await testRealm.realmIndexUpdater.fullIndex(userInitiatedPriority);

          let indexUpdatedCall = notifyStub
            .getCalls()
            .find(
              (c) =>
                c.args[0] === REALM_INDEX_UPDATED_CHANNEL &&
                c.args[1] === realmURL.href,
            );

          assert.ok(
            indexUpdatedCall,
            'worker emitted realm_index_updated for the realm URL after the from-scratch swap',
          );
        } finally {
          notifyStub.restore();
        }
      });
    },
  );

  // CS-11245: bootstrap realms (kind='bootstrap': base, catalog, skills,
  // …) full-index on every realm-server boot. The from-scratch-index
  // worker that picks up the resulting job fans HTTP source reads
  // through the load balancer, which during a rolling deploy can land
  // on a still-warm pre-deploy peer whose `#sourceCache` is populated
  // from pre-rsync bytes. `Realm.#startup` now broadcasts a
  // `realm_file_changes:<url>:*` NOTIFY before enqueueing the
  // from-scratch-index, so every peer drops its cache for this URL
  // and the next HTTP read falls through to `/persistent/` (EFS,
  // already brought up to date by the new container's
  // `setup:<realm>-in-deployment` rsync). The broadcast is the
  // prevent layer; without it the reindex persists stale bytes into
  // `boxel_index.pristine_doc` plus sticky `error_doc` rows that
  // survive past fleet stabilization (see CS-11245 for the
  // originating incident).
  module(
    '#startup broadcasts source-cache wipe for bootstrap realms (CS-11245)',
    function (hooks) {
      let dbAdapter: PgAdapter;
      let publisher: import('@cardstack/runtime-common').QueuePublisher;
      let runner: import('@cardstack/runtime-common').QueueRunner;
      setupDB(hooks, {
        beforeEach: async (adapter, pub, run) => {
          dbAdapter = adapter;
          publisher = pub;
          runner = run;
        },
      });

      hooks.afterEach(function () {
        sinon.restore();
      });

      const startupRealmURL = 'http://127.0.0.1:6666/startup/';

      async function buildStartupRealm({
        fullIndexOnStartup,
      }: {
        fullIndexOnStartup: boolean;
      }): Promise<Realm> {
        let tmp = dirSync();
        let dir = join(tmp.name, 'startup-realm');
        ensureDirSync(dir);
        writeJSONSync(join(dir, 'realm.json'), {
          data: {
            type: 'card',
            attributes: { cardInfo: { name: 'Startup Realm' } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/realm-config',
                name: 'RealmConfig',
              },
            },
          },
        });
        let virtualNetwork = createVirtualNetwork();
        let prerenderer = await getTestPrerenderer();
        let definitionLookup = new CachingDefinitionLookup(
          dbAdapter,
          prerenderer,
          virtualNetwork,
          testCreatePrerenderAuth,
        );
        let { realm } = await createRealm({
          dir,
          definitionLookup,
          realmURL: startupRealmURL,
          permissions: { '*': ['read'] },
          virtualNetwork,
          publisher,
          runner,
          dbAdapter,
          ...(fullIndexOnStartup ? { fullIndexOnStartup: true as const } : {}),
        });
        return realm;
      }

      test('bootstrap realm emits realm_file_changes wildcard NOTIFY before enqueuing the from-scratch-index', async function (assert) {
        let originalNotify = dbAdapter.notify.bind(dbAdapter);
        let notifyStub = sinon
          .stub(dbAdapter, 'notify')
          .callsFake((channel, payload) => originalNotify(channel, payload));
        // Stub fullIndex so the test doesn't actually run a from-scratch
        // pass — we only care that the broadcast precedes the call.
        let fullIndexStub = sinon
          .stub(RealmIndexUpdater.prototype, 'fullIndex')
          .resolves();

        let realm = await buildStartupRealm({ fullIndexOnStartup: true });
        await realm.start();

        let wildcardNotifyCall = notifyStub
          .getCalls()
          .find(
            (c) =>
              c.args[0] === REALM_FILE_CHANGES_CHANNEL &&
              c.args[1] === `${startupRealmURL}:*`,
          );

        assert.ok(
          wildcardNotifyCall,
          'realm_file_changes wildcard NOTIFY was emitted for the realm URL during startup',
        );
        assert.strictEqual(
          fullIndexStub.callCount,
          1,
          'RealmIndexUpdater.fullIndex was invoked exactly once on startup',
        );
        assert.ok(
          wildcardNotifyCall?.calledBefore(fullIndexStub.getCall(0)),
          'the NOTIFY happened before from-scratch-index was enqueued',
        );
      });

      test('non-bootstrap realm (isNewIndex-only branch) does NOT broadcast on startup', async function (assert) {
        let originalNotify = dbAdapter.notify.bind(dbAdapter);
        let notifyStub = sinon
          .stub(dbAdapter, 'notify')
          .callsFake((channel, payload) => originalNotify(channel, payload));
        let fullIndexStub = sinon
          .stub(RealmIndexUpdater.prototype, 'fullIndex')
          .resolves();

        let realm = await buildStartupRealm({ fullIndexOnStartup: false });
        await realm.start();

        let wildcardNotifyCall = notifyStub
          .getCalls()
          .find(
            (c) =>
              c.args[0] === REALM_FILE_CHANGES_CHANNEL &&
              c.args[1] === `${startupRealmURL}:*`,
          );

        assert.strictEqual(
          wildcardNotifyCall,
          undefined,
          'no realm_file_changes wildcard NOTIFY on a first-mount fresh-index realm whose kind is not bootstrap',
        );
        assert.strictEqual(
          fullIndexStub.callCount,
          1,
          'fullIndex still ran via the isNewIndex branch, even without a broadcast',
        );
      });
    },
  );

  // Regression coverage for the persist-after-invalidate race in
  // Realm.#sourceCache — the source-read analogue of the
  // #transpiledModuleCache race above. The source read reads bytes from
  // disk under an await, then writes #sourceCache. If invalidateCache fires
  // inside that window — e.g. a DELETE removing the file while a worker's
  // indexing fetch of the same source is still in flight — the in-flight
  // read's set would otherwise re-fill the slot invalidate just cleared,
  // leaving a subsequent GET serving a file that is already gone from disk.
  // The reader snapshots the source-cache generation before its first await
  // and discards its set when the generation moved.
  //
  // __testOnlyDelaySourceCacheSet parks a source read at the exact post-read,
  // pre-set point so the tests can fire invalidate / delete concurrently and
  // assert on the next request's x-boxel-cache header (and HTTP status, for
  // the delete case) deterministically — no reliance on real worker timing.
  module('Realm.#sourceCache set-after-invalidate race', function (hooks) {
    let realmURL = new URL('http://127.0.0.1:4444/test/');
    let testRealm: Realm;
    let request: RealmRequest;

    function onRealmSetup(args: {
      testRealm: Realm;
      testRealmHttpServer: Server;
      request: SuperTest<Test>;
    }) {
      testRealm = args.testRealm;
      request = withRealmPath(args.request, realmURL);
    }

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      realmURL,
      permissions: {
        '*': ['read', 'write'],
        user: ['read', 'write', 'realm-owner'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup,
    });

    function authHeader() {
      return `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
    }

    // supertest's Test is a thenable — an identity .then() forces the HTTP
    // request to dispatch now so the caller can race other work against the
    // in-flight read instead of waiting on an await to start it.
    function fireSourceRequest(path: string): Promise<{ status: number }> {
      return request
        .get(`/${path}`)
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', authHeader())
        .then((r) => r as { status: number });
    }

    // Install a gate that parks the next source read AFTER it has read bytes
    // from disk but BEFORE it writes #sourceCache. `entered` resolves once a
    // read is actually parked, so tests never depend on a fixed timeout.
    function parkNextSourceRead(): {
      release: () => void;
      entered: Promise<void>;
    } {
      let release: () => void = () => {};
      let gate = new Promise<void>((r) => {
        release = r;
      });
      let signalEntered: () => void = () => {};
      let entered = new Promise<void>((r) => {
        signalEntered = r;
      });
      testRealm.__testOnlyDelaySourceCacheSet(() => {
        signalEntered();
        return gate;
      });
      return { release, entered };
    }

    test('in-flight source read is dropped when invalidateCache fires concurrently', async function (assert) {
      let modulePath = 'source-race-invalidate.gts';
      await testRealm.write(modulePath, 'export const v = 1;\n');
      testRealm.__testOnlyClearCaches();

      let { release, entered } = parkNextSourceRead();
      let inflight: Promise<{ status: number }> | undefined;
      try {
        inflight = fireSourceRequest(modulePath);
        await entered;

        // Invalidate mid-read: bumps the source-cache generation and clears
        // the slot. The parked read's post-gate set must be discarded.
        testRealm.invalidateCache(modulePath);

        // Stop parking so the assertion request below runs unblocked, then
        // release the in-flight read.
        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        release();

        let response = await inflight;
        assert.strictEqual(
          response.status,
          200,
          'in-flight read still serves the bytes it read at request time',
        );
      } finally {
        release();
        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        if (inflight) {
          await inflight.catch(() => {});
        }
      }

      let nextResponse = await request
        .get(`/${modulePath}`)
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', authHeader());
      assert.strictEqual(
        nextResponse.headers['x-boxel-cache'],
        'miss',
        'next source request is a cache miss — the in-flight read did not re-fill the slot invalidate cleared',
      );
    });

    test('a source read in flight during a delete does not leave the deleted file served from cache', async function (assert) {
      let modulePath = 'source-race-delete.gts';
      await testRealm.write(modulePath, 'export const v = 1;\n');
      testRealm.__testOnlyClearCaches();

      let { release, entered } = parkNextSourceRead();
      let inflight: Promise<{ status: number }> | undefined;
      try {
        inflight = fireSourceRequest(modulePath);
        await entered;

        // Delete the file while the read is parked. _deleteUnlocked removes
        // the file from disk AND calls invalidateCache(path) synchronously —
        // exactly the concurrency the boxel-cli `push --delete` flake hit,
        // where a worker's indexing fetch of the source was in flight when
        // the DELETE landed and re-cached the just-removed bytes.
        await testRealm.delete(modulePath, { waitForIndex: false });

        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        release();
        await inflight;
      } finally {
        release();
        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        if (inflight) {
          await inflight.catch(() => {});
        }
      }

      let afterDelete = await request
        .get(`/${modulePath}`)
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', authHeader());
      assert.strictEqual(
        afterDelete.status,
        404,
        'the deleted source is gone — without the generation guard the parked read would re-cache it and this would be a stale 200',
      );
    });

    test('invalidateCache of an unrelated path does not drop the in-flight source set', async function (assert) {
      let primaryPath = 'source-race-primary.gts';
      let unrelatedPath = 'source-race-unrelated.gts';
      await testRealm.write(primaryPath, 'export const v = 1;\n');
      await testRealm.write(unrelatedPath, 'export const v = 2;\n');
      testRealm.__testOnlyClearCaches();

      let { release, entered } = parkNextSourceRead();
      let inflight: Promise<{ status: number }> | undefined;
      try {
        inflight = fireSourceRequest(primaryPath);
        await entered;

        // Invalidate a DIFFERENT path mid-read. primaryPath's generation is
        // unchanged, so its set must proceed.
        testRealm.invalidateCache(unrelatedPath);

        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        release();
        await inflight;
      } finally {
        release();
        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        if (inflight) {
          await inflight.catch(() => {});
        }
      }

      let nextResponse = await request
        .get(`/${primaryPath}`)
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', authHeader());
      assert.strictEqual(
        nextResponse.headers['x-boxel-cache'],
        'hit',
        'cross-path invalidate did not poison the in-flight source set — per-path scoping is correct',
      );
    });

    test('in-flight source read is dropped when __testOnlyClearCaches fires concurrently', async function (assert) {
      let modulePath = 'source-race-clear.gts';
      await testRealm.write(modulePath, 'export const v = 1;\n');
      testRealm.__testOnlyClearCaches();

      let { release, entered } = parkNextSourceRead();
      let inflight: Promise<{ status: number }> | undefined;
      try {
        inflight = fireSourceRequest(modulePath);
        await entered;

        // Global wipe mid-read. The path-level counter is reset to 0
        // alongside the parked read's snapshot value, so only the global
        // generation distinguishes pre/post-wipe — that's what catches the
        // race here. (__testOnlyClearCaches does not touch the delay hook.)
        testRealm.__testOnlyClearCaches();

        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        release();
        await inflight;
      } finally {
        release();
        testRealm.__testOnlyDelaySourceCacheSet(undefined);
        if (inflight) {
          await inflight.catch(() => {});
        }
      }

      let nextResponse = await request
        .get(`/${modulePath}`)
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', authHeader());
      assert.strictEqual(
        nextResponse.headers['x-boxel-cache'],
        'miss',
        'next source request is a cache miss — the global generation bump catches the race the path counter alone would miss',
      );
    });
  });
});

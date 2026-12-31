import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
const { ensureDirSync, writeJSONSync } = fsExtra;
import { dirSync } from 'tmp';
import type {
  LooseSingleCardDocument,
  ModuleRenderResponse,
  Prerenderer,
  Realm,
  RenderError,
  RenderVisitResponse,
  QueuePublisher,
  QueueRunner,
} from '@cardstack/runtime-common';
import {
  CachingDefinitionLookup,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';
import {
  createRealm,
  createVirtualNetwork,
  getTestPrerenderer,
  setupDB,
  setupPermissionedRealmCached,
  testCreatePrerenderAuth,
} from '../helpers/index.ts';
import type { PgAdapter } from '@cardstack/postgres';

// `_readiness-check` answers whether one realm's content is ready, not whether
// the server is healthy, so a caller that polls it needs to be able to tell a
// not-yet from a never. These cover the not-ready response's contract: the
// status, the retry hint, and the header naming which stage is outstanding.
module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('readiness check', function (hooks) {
    let testRealm: Realm;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      permissions: {
        '*': ['read'],
      },
      onRealmSetup(args: {
        testRealm: Realm;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = args.request;
        dbAdapter = args.dbAdapter;
      },
    });

    test('an idle realm reports ready', async function (assert) {
      let response = await request
        .get('/_readiness-check')
        .set('Accept', SupportedMimeType.RealmInfo);
      assert.strictEqual(response.status, 200, 'reports ready');
    });

    // The same lane, holding the one member of it that does not write the
    // index. The daily scoped-css GC enqueues one of these per realm, so on a
    // backed-up background queue this is the state every realm sits in for as
    // long as the sweep takes to drain. Gating on the bare lane answers 503 for
    // all of them — a realm whose index is in fact current.
    test('a parked scoped-css-gc job leaves the realm ready', async function (assert) {
      let [{ id: parkedJobId }] = (await dbAdapter.execute(
        `INSERT INTO jobs (job_type, concurrency_group, timeout, priority, args)
           VALUES ('scoped-css-gc', $1, 3600, 0, $2)
           RETURNING id`,
        {
          bind: [
            indexingConcurrencyGroup(testRealm.url),
            JSON.stringify({ realmUrl: testRealm.url }),
          ],
        },
      )) as { id: number }[];
      // The reservation is what keeps the job in the lane: this realm has a
      // worker, and a job it drained would clear the lane and pass the test
      // without the narrowing doing anything.
      await dbAdapter.execute(
        `INSERT INTO job_reservations (job_id, locked_until, worker_id)
           VALUES ($1, NOW() + interval '5 minutes', 'peer-replica-worker')`,
        { bind: [parkedJobId] },
      );

      let response = await request
        .get('/_readiness-check')
        .set('Accept', SupportedMimeType.RealmInfo);

      let [job] = (await dbAdapter.execute(
        `SELECT status FROM jobs WHERE id = $1`,
        { bind: [parkedJobId] },
      )) as { status: string }[];
      assert.strictEqual(
        job.status,
        'unfulfilled',
        'the job was still in the lane when readiness answered',
      );
      assert.strictEqual(
        response.status,
        200,
        'reports ready — a queued sweep says nothing about the index',
      );
    });

    // Park a job in this realm's index lane behind a live reservation — the
    // state a peer replica's in-progress index leaves in the database, and one
    // no worker here can claim, since pg-queue skips any concurrency group
    // holding a valid reservation. The realm is mounted, indexed and idle in
    // this process, so both in-process gates fall through and the shared-state
    // gate is the only thing left to answer.
    test('an outstanding index job yields 503 naming the index stage, not a premature 200', async function (assert) {
      let [{ id: parkedJobId }] = (await dbAdapter.execute(
        `INSERT INTO jobs (job_type, concurrency_group, timeout, priority, args)
           VALUES ('from-scratch-index', $1, 3600, 10, $2)
           RETURNING id`,
        {
          bind: [
            indexingConcurrencyGroup(testRealm.url),
            JSON.stringify({ realmURL: testRealm.url }),
          ],
        },
      )) as { id: number }[];
      await dbAdapter.execute(
        `INSERT INTO job_reservations (job_id, locked_until, worker_id)
           VALUES ($1, NOW() + interval '5 minutes', 'peer-replica-worker')`,
        { bind: [parkedJobId] },
      );

      let response = await request
        .get('/_readiness-check')
        .set('Accept', SupportedMimeType.RealmInfo);

      assert.strictEqual(
        response.status,
        503,
        'reports not-ready rather than a premature 200',
      );
      assert.strictEqual(
        response.get('X-Boxel-Not-Ready'),
        'index',
        'names the index lane as the outstanding stage',
      );
      assert.strictEqual(
        response.get('Retry-After'),
        '1',
        'tells the caller to poll again',
      );
      assert.true(
        (response.get('Access-Control-Expose-Headers') ?? '').includes(
          'X-Boxel-Not-Ready',
        ),
        'the stage header is readable cross-origin',
      );
      assert.true(
        (response.get('Access-Control-Expose-Headers') ?? '').includes(
          'Retry-After',
        ),
        'the retry hint is readable cross-origin',
      );
    });

    // An indexed row with no rendered HTML: the state a realm sits in while its
    // prerender_html job waits behind a long queue. The index gates all pass,
    // so the HTML gate alone decides the answer, and it must answer within the
    // request budget like the others. A poller with a per-attempt timeout
    // shorter than a longer hold never sees the stage it is waiting on.
    test('HTML behind the index yields 503 naming the prerender-html stage within the request budget', async function (assert) {
      let cardURL = `${testRealm.url}unrendered-card`;
      await dbAdapter.execute(
        `INSERT INTO boxel_index
           (url, file_alias, realm_url, type, generation, is_deleted, has_error, error_doc)
         VALUES ($1, $1, $2, 'instance', 1, false, false, NULL)`,
        { bind: [cardURL, testRealm.url] },
      );

      let startedAt = Date.now();
      let response = await request
        .get('/_readiness-check?awaitPrerenderHtml=true')
        .set('Accept', SupportedMimeType.RealmInfo);
      let elapsed = Date.now() - startedAt;

      assert.strictEqual(
        response.status,
        503,
        'reports not-ready rather than a premature 200',
      );
      assert.strictEqual(
        response.get('X-Boxel-Not-Ready'),
        'prerender-html',
        'names the prerendered HTML as the outstanding stage',
      );
      assert.strictEqual(
        response.get('Retry-After'),
        '1',
        'tells the caller to poll again',
      );
      // The request budget is 10s and the HTML wait's own default is 60s.
      // A ceiling between the two shows that the request budget applies,
      // with room for a loaded CI box.
      assert.true(
        elapsed < 30_000,
        `answered within the request budget (took ${elapsed}ms)`,
      );
    });
  });

  // A realm that is mounted but whose start() has not completed. The gate in
  // front of that state is the one a publish poll sits behind: a brand-new
  // published realm is mounted and serving before its from-scratch index
  // finishes. The realm here is deliberately never started, which is the
  // never-settles end of that spectrum — a startup that hangs rather than one
  // that is merely slow. The endpoint must still answer.
  module('startup that has not completed', function (hooks) {
    let dbAdapter: PgAdapter;
    let publisher: QueuePublisher;
    let runner: QueueRunner;

    setupDB(hooks, {
      beforeEach: async (adapter, pub, run) => {
        dbAdapter = adapter;
        publisher = pub;
        runner = run;
      },
    });

    const unstartedRealmURL = 'http://127.0.0.1:6677/unstarted/';

    async function buildUnstartedRealm(): Promise<Realm> {
      let dir = join(dirSync().name, 'unstarted-realm');
      ensureDirSync(dir);
      writeJSONSync(join(dir, 'realm.json'), {
        data: {
          type: 'card',
          attributes: { cardInfo: { name: 'Unstarted Realm' } },
          meta: {
            adoptsFrom: {
              module: '@cardstack/base/realm-config',
              name: 'RealmConfig',
            },
          },
        },
      });
      let virtualNetwork = createVirtualNetwork();
      let definitionLookup = new CachingDefinitionLookup(
        dbAdapter,
        await getTestPrerenderer(),
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      // createRealm constructs without starting, so #startedUp stays pending
      // for as long as this realm exists.
      let { realm } = await createRealm({
        dir,
        definitionLookup,
        realmURL: unstartedRealmURL,
        permissions: { '*': ['read'] },
        virtualNetwork,
        publisher,
        runner,
        dbAdapter,
      });
      return realm;
    }

    test('answers 503 naming the startup stage instead of holding the request open', async function (assert) {
      let realm = await buildUnstartedRealm();
      let startedAt = Date.now();
      let response = await realm.handle(
        new Request(`${unstartedRealmURL}_readiness-check`, {
          headers: { Accept: SupportedMimeType.RealmInfo },
        }),
      );
      let elapsed = Date.now() - startedAt;

      assert.ok(response, 'the realm handled the request');
      assert.strictEqual(
        response!.status,
        503,
        'reports not-ready rather than hanging until the caller gives up',
      );
      assert.strictEqual(
        response!.headers.get('X-Boxel-Not-Ready'),
        'startup',
        'names startup — not the shared index lane — as the outstanding stage',
      );
      assert.strictEqual(
        response!.headers.get('Retry-After'),
        '1',
        'tells the caller to poll again',
      );
      // The budget bounds one request; the assertion is that the request came
      // back on its own rather than being released by something else. A
      // generous ceiling keeps this from failing on a loaded CI box.
      assert.true(
        elapsed < 60_000,
        `answered within the in-process budget (took ${elapsed}ms)`,
      );
    });
  });

  // A brand-new realm whose first from-scratch index cannot complete is the
  // other way a readiness poll could run forever. Here every render times out
  // with the page idle — the shape a prerender takes when its browser cannot
  // reach an origin it needs. Whether a base module renders decides what that
  // means: when it cannot, the job gives up after a few files instead of
  // paying the full render timeout for every file, and the realm reports that
  // as a terminal not-ready rather than a ready over an empty index; when it
  // can, the idle timeouts are the cards' own and the pass completes.
  module('boot index whose renders all time out idle', function (hooks) {
    let dbAdapter: PgAdapter;
    let publisher: QueuePublisher;
    let runner: QueueRunner;

    setupDB(hooks, {
      beforeEach: async (adapter, pub, run) => {
        dbAdapter = adapter;
        publisher = pub;
        runner = run;
      },
    });

    const realmURL = 'http://127.0.0.1:6678/idle-timeouts/';
    const cardCount = 6;

    function moduleResponse(
      url: string,
      outcome: 'ready' | 'timeout',
    ): ModuleRenderResponse {
      let base = {
        id: url,
        nonce: 'canary',
        isShimmed: false,
        lastModified: 0,
        createdAt: 0,
        deps: [],
        definitions: {},
      };
      if (outcome === 'ready') {
        return { ...base, status: 'ready' };
      }
      return {
        ...base,
        status: 'error',
        error: {
          type: 'module-error',
          error: {
            id: url,
            status: 504,
            title: 'Render timeout',
            message: 'Render timed-out after 60000 ms',
            additionalErrors: null,
          },
        },
      };
    }

    function idleTimeoutFileSystem(): Record<string, LooseSingleCardDocument> {
      let fileSystem: Record<string, LooseSingleCardDocument> = {
        'realm.json': {
          data: {
            type: 'card',
            attributes: { cardInfo: { name: 'Idle Timeouts Realm' } },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/base/realm-config'),
                name: 'RealmConfig',
              },
            },
          },
        },
      };
      for (let i = 0; i < cardCount; i++) {
        fileSystem[`card-${i}.json`] = {
          data: {
            type: 'card',
            attributes: { title: `Card ${i}` },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/base/card-api'),
                name: 'CardDef',
              },
            },
          },
        };
      }
      return fileSystem;
    }

    // A realm whose every index visit times out idle, with the canary module
    // render behaving as `canary` says; started, so its boot index has run.
    // `setCanary` changes how the canary renders from then on, so a later pass
    // can behave differently from the boot index.
    async function startRealmWithIdleTimeouts(
      initialCanary: 'ready' | 'timeout',
    ) {
      let canary = initialCanary;
      let real = await getTestPrerenderer();
      let indexVisits: string[] = [];
      let canaryRenders = 0;
      let prerenderer: Prerenderer = {
        prerenderModule: async (args) => {
          // The prerender-html job that follows a completed pass may render
          // modules too; only the canary's module counts here.
          if (args.url === '@cardstack/base/card-api') {
            canaryRenders++;
          }
          return moduleResponse(args.url, canary);
        },
        runCommand: (args) => real.runCommand(args),
        releaseBatch: async () => {},
        prerenderVisit: async (args) => {
          if (args.visitType === 'index') {
            indexVisits.push(args.url);
          }
          return idleTimeoutVisitResponse(args.url);
        },
      };
      let virtualNetwork = createVirtualNetwork();
      let definitionLookup = new CachingDefinitionLookup(
        dbAdapter,
        real,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      let dir = join(dirSync().name, 'idle-timeouts');
      ensureDirSync(dir);
      let { realm } = await createRealm({
        dir,
        fileSystem: idleTimeoutFileSystem(),
        definitionLookup,
        realmURL,
        permissions: { '*': ['read'] },
        virtualNetwork,
        publisher,
        runner,
        dbAdapter,
        withWorker: true,
        prerenderer,
      });
      virtualNetwork.mount(realm.handle);
      // Startup awaits a brand-new index's from-scratch job; the job's failure
      // is swallowed there, so this resolves either way.
      await realm.start();
      let [job] = (await dbAdapter.execute(
        `SELECT status, result FROM jobs
           WHERE job_type = 'from-scratch-index' AND concurrency_group = $1`,
        { bind: [indexingConcurrencyGroup(realm.url)] },
      )) as { status: string; result: unknown }[];
      return {
        realm,
        setCanary: (next: 'ready' | 'timeout') => {
          canary = next;
        },
        indexVisits,
        canaryRenders: () => canaryRenders,
        job,
        readiness: await readinessOf(realm),
      };
    }

    async function readinessOf(realm: Realm) {
      let response = await realm.handle(
        new Request(`${realmURL}_readiness-check`, {
          headers: { Accept: SupportedMimeType.RealmInfo },
        }),
      );
      return response!;
    }

    // The response the prerender server sends for a render that hit its
    // timeout while waiting on nothing: a `Render timeout` error on the pass
    // and on `pageUnusableError`, with the diagnostics captured as the timer
    // fired showing a responsive, idle page.
    function idleTimeoutVisitResponse(url: string): RenderVisitResponse {
      let timeout: RenderError = {
        type: 'instance-error',
        error: {
          id: url,
          status: 504,
          title: 'Render timeout',
          message: 'Render timed-out after 60000 ms',
          additionalErrors: null,
        },
        evict: true,
      };
      return {
        card: {
          serialized: null,
          searchDoc: null,
          displayNames: null,
          deps: null,
          types: null,
          isolatedHTML: null,
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
          error: timeout,
        },
        pageUnusableError: timeout,
        meta: {
          diagnostics: {
            mainThreadResponsive: true,
            scriptBusyFraction: 0,
            pendingNetworkRequests: [],
            inFlightModuleImports: [],
            cardDocsInFlight: [],
            fileMetaDocsInFlight: [],
          },
        },
      };
    }

    test('gives up when a base module cannot render either, and reports the failure as terminal', async function (assert) {
      let { indexVisits, canaryRenders, job, readiness } =
        await startRealmWithIdleTimeouts('timeout');

      // Three consecutive idle timeouts trigger the canary; the render-ahead
      // loop may have started one more visit before the third was finished.
      assert.true(
        indexVisits.length >= 3,
        `made at least the three visits it takes to give up (made ${indexVisits.length})`,
      );
      assert.true(
        indexVisits.length <= 4,
        `gave up after ${indexVisits.length} index visits rather than visiting all ${cardCount} files`,
      );
      assert.strictEqual(canaryRenders(), 1, 'rendered the canary once');

      assert.strictEqual(job.status, 'rejected', 'the job was rejected');
      let reason = JSON.stringify(job.result);
      assert.true(
        reason.includes('timed out with the page idle'),
        'the rejection names the idle timeouts',
      );
      assert.true(
        reason.includes('a base module could not render either'),
        'the rejection names the failed canary',
      );

      assert.strictEqual(readiness.status, 503, 'reports not-ready');
      assert.strictEqual(
        readiness.headers.get('X-Boxel-Not-Ready'),
        'index-failed',
        'names the failed boot index as the stage',
      );
      assert.strictEqual(
        readiness.headers.get('Retry-After'),
        null,
        'carries no retry hint: the state is terminal',
      );
      let body = await readiness.text();
      assert.true(
        body.includes('timed out with the page idle'),
        `the body carries the failure: ${body}`,
      );
    });

    // A write's incremental pass writes index rows and advances the realm's
    // generation, but it indexes only the file it names. The realm's other
    // files were never indexed, so the failure stands.
    test('a write after the failed boot index leaves the realm index-failed', async function (assert) {
      let { realm, readiness } = await startRealmWithIdleTimeouts('timeout');
      assert.strictEqual(
        readiness.headers.get('X-Boxel-Not-Ready'),
        'index-failed',
        'the boot index failed',
      );

      await realm.write(
        'card-extra.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { title: 'Extra' },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/base/card-api'),
                name: 'CardDef',
              },
            },
          },
        }),
      );
      await realm.indexing();
      let [generation] = (await dbAdapter.execute(
        `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
        { bind: [realm.url] },
      )) as { current_generation: number | string }[];
      assert.true(
        Number(generation?.current_generation) > 0,
        "the write's pass committed index rows for the realm",
      );

      let after = await readinessOf(realm);
      assert.strictEqual(after.status, 503, 'still reports not-ready');
      assert.strictEqual(
        after.headers.get('X-Boxel-Not-Ready'),
        'index-failed',
        'still names the failed boot index',
      );
      assert.strictEqual(
        after.headers.get('Retry-After'),
        null,
        'still carries no retry hint',
      );
    });

    // A completed from-scratch pass is the only way out of `index-failed`
    // once a write has landed, so the reindex must record a full index.
    test('a reindex that completes after a write clears index-failed', async function (assert) {
      let { realm, setCanary } = await startRealmWithIdleTimeouts('timeout');
      await realm.write(
        'card-extra.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { title: 'Extra' },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/base/card-api'),
                name: 'CardDef',
              },
            },
          },
        }),
      );
      await realm.indexing();
      assert.strictEqual(
        (await readinessOf(realm)).headers.get('X-Boxel-Not-Ready'),
        'index-failed',
        'the write left the realm index-failed',
      );

      setCanary('ready');
      await realm.reindex();

      let after = await readinessOf(realm);
      assert.strictEqual(
        after.status,
        200,
        'the completed reindex made the realm ready',
      );
    });

    // A reindex can take a long time. While it is queued or running, a
    // poller must keep waiting rather than stop on the earlier failure.
    test('a queued reindex of a failed realm reports index, not index-failed', async function (assert) {
      let { realm } = await startRealmWithIdleTimeouts('timeout');
      let [{ id: parkedJobId }] = (await dbAdapter.execute(
        `INSERT INTO jobs (job_type, concurrency_group, timeout, priority, args)
           VALUES ('from-scratch-index', $1, 3600, 10, $2)
           RETURNING id`,
        {
          bind: [
            indexingConcurrencyGroup(realm.url),
            JSON.stringify({ realmURL: realm.url }),
          ],
        },
      )) as { id: number }[];
      // Reserved by a peer, so no worker here claims and fails it.
      await dbAdapter.execute(
        `INSERT INTO job_reservations (job_id, locked_until, worker_id)
           VALUES ($1, NOW() + interval '5 minutes', 'peer-replica-worker')`,
        { bind: [parkedJobId] },
      );

      let response = await readinessOf(realm);
      assert.strictEqual(response.status, 503, 'reports not-ready');
      assert.strictEqual(
        response.headers.get('X-Boxel-Not-Ready'),
        'index',
        'names the reindex as the outstanding stage',
      );
      assert.strictEqual(
        response.headers.get('Retry-After'),
        '1',
        'tells the poller to come back',
      );
    });

    test("keeps going when a base module renders: the idle timeouts are the cards' own", async function (assert) {
      let { indexVisits, canaryRenders, job, readiness } =
        await startRealmWithIdleTimeouts('ready');

      // Every card plus realm.json.
      assert.strictEqual(
        indexVisits.length,
        cardCount + 1,
        'visited every file',
      );
      // One canary per run of three idle timeouts: seven files, two canaries.
      assert.strictEqual(canaryRenders(), 2, 'rendered the canary per streak');
      assert.strictEqual(job.status, 'resolved', 'the job completed');
      let [generation] = (await dbAdapter.execute(
        `SELECT full_index_built FROM realm_generations WHERE realm_url = $1`,
        { bind: [realmURL] },
      )) as { full_index_built: boolean }[];
      assert.true(
        generation?.full_index_built,
        'the completed pass recorded a full index, so a later failed one leaves the realm ready',
      );
      assert.strictEqual(
        readiness.status,
        200,
        'the realm is ready: its index exists, with the files recorded as errors',
      );
    });
  });
});

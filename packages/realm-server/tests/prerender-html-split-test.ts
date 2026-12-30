import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import sinon from 'sinon';

import {
  IndexWriter,
  VirtualNetwork,
  getQueueJobCoalesceHandler,
  hostRoutesReadURL,
  markVisitRequestFailure,
  renderScopeFor,
  systemInitiatedPrerenderHtmlPriority,
  systemInitiatedPriority,
  userInitiatedPrerenderHtmlPriority,
  userInitiatedPriority,
  type CardSourceVisitArgs,
  type DefinitionLookup,
  type Diagnostics,
  type IndexingProgressEvent,
  type Prerenderer,
  type QueueCoalesceCandidate,
  type QueueCoalesceContext,
  type QueueJobSpec,
  type QueuePublisher,
  type Reader,
} from '@cardstack/runtime-common';
import {
  enqueuePrerenderHtmlJob,
  prerenderHtmlPriority,
  type PrerenderHtmlEnqueueArgs,
} from '@cardstack/runtime-common/jobs/prerender-html';
import { runPrerenderHtmlPass } from '@cardstack/runtime-common/index-runner/prerender-html-visit';
// Registers the `prerender_html` coalesce handler at load time.
import '@cardstack/runtime-common/tasks/prerender-html';
import type { PrerenderHtmlArgs } from '@cardstack/runtime-common/tasks/prerender-html';
import {
  forgetReleasedJob,
  JobReleasedError,
  releaseJob,
} from '@cardstack/runtime-common/queue';
import type { SpawningIndexPass } from '@cardstack/runtime-common/jobs/prerender-html';
import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

// These tests exercise the pass's visit / tombstone / resume logic, not the
// from-scratch module pre-warm sweep, so they run with `preWarm: false`. The
// pre-warm deps are consumed only on the sweep path, so they can be stubbed —
// spread into each `runPrerenderHtmlPass` call.
const noPreWarmDeps = {
  preWarm: false as const,
  definitionLookup: {} as unknown as DefinitionLookup,
  fetch: (() => {
    throw new Error(
      'fetch is not used by the prerender-html pass when preWarm is false',
    );
  }) as unknown as typeof globalThis.fetch,
  realmOwnerUserId: 'test_realm',
};

// The spawning index passes of the given jobs, one pass per job, each with a
// pass id derived from its job id.
function passes(...jobIds: number[]): SpawningIndexPass[] {
  return jobIds.map((jobId) => ({
    jobId,
    passId: `pass-${jobId}`,
    reservationId: null,
  }));
}

function prerenderHtmlArgs(
  overrides: Partial<PrerenderHtmlArgs> = {},
): PrerenderHtmlArgs {
  return {
    realmURL: testRealm,
    realmUsername: 'test_realm',
    changes: [{ url: `${testRealm}1.json`, operation: 'update' }],
    spawningIndexPasses: passes(100),
    generation: 1,
    loaderEpoch: 'epoch-a',
    spawningJobId: 100,
    coalescedPublishes: null,
    preWarm: false,
    announce: true,
    runIndexing: null,
    ...overrides,
  };
}

function spec(
  args: unknown,
  overrides: Partial<QueueJobSpec> = {},
): QueueJobSpec {
  return {
    jobType: 'prerender_html',
    concurrencyGroup: `prerender-html:${testRealm}`,
    timeout: 600,
    priority: 0,
    args: args as QueueJobSpec['args'],
    ...overrides,
  };
}

function candidate(
  id: number,
  args: unknown,
  overrides: Partial<QueueJobSpec> = {},
): QueueCoalesceCandidate {
  return { id, ...spec(args, overrides) };
}

function context(
  overrides: Partial<QueueCoalesceContext> = {},
): QueueCoalesceContext {
  return {
    incoming: spec(prerenderHtmlArgs()),
    candidates: [],
    inFlightCandidates: [],
    ...overrides,
  };
}

module(basename(import.meta.filename), function () {
  module('prerender_html coalesce decision', function () {
    let coalesce = getQueueJobCoalesceHandler('prerender_html')!;

    test('a coalesce handler is registered for prerender_html', function (assert) {
      assert.ok(coalesce, 'handler is registered');
    });

    test('inserts when there is no candidate to merge into', function (assert) {
      let decision = coalesce(context());
      assert.deepEqual(decision, { type: 'insert' });
    });

    test('joins a pending job, merging changes update-wins and waiting on every spawning index job', function (assert) {
      let existing = prerenderHtmlArgs({
        changes: [
          { url: `${testRealm}1.json`, operation: 'delete' },
          { url: `${testRealm}2.json`, operation: 'update' },
        ],
        spawningIndexPasses: passes(100),
        loaderEpoch: 'epoch-old',
        spawningJobId: 100,
      });
      let incoming = prerenderHtmlArgs({
        changes: [
          { url: `${testRealm}1.json`, operation: 'update' },
          { url: `${testRealm}3.json`, operation: 'update' },
        ],
        spawningIndexPasses: passes(200),
        loaderEpoch: 'epoch-new',
        spawningJobId: 200,
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming, { priority: 9, timeout: 300 }),
          candidates: [candidate(42, existing, { priority: 0, timeout: 600 })],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      assert.strictEqual(decision.jobId, 42);
      assert.strictEqual(
        decision.update?.priority,
        9,
        'priority is the max across publishes',
      );
      assert.strictEqual(
        decision.update?.timeout,
        600,
        'timeout is the max across publishes',
      );
      let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
      assert.deepEqual(
        mergedArgs.spawningIndexPasses,
        passes(100, 200),
        'the merged job waits on the index passes behind both publishes',
      );
      assert.strictEqual(
        mergedArgs.generation,
        1,
        'the older-worker fallback generation is the max across publishes',
      );
      assert.strictEqual(
        mergedArgs.loaderEpoch,
        'epoch-new',
        'the loader epoch is the newer enqueue’s',
      );
      assert.strictEqual(
        mergedArgs.spawningJobId,
        200,
        'the spawning job id follows the newer enqueue',
      );
      let byUrl = new Map(
        mergedArgs.changes.map((change) => [change.url, change.operation]),
      );
      assert.strictEqual(
        byUrl.get(`${testRealm}1.json`),
        'update',
        'update wins across merged changes: a pending delete must not swallow a later re-create',
      );
      assert.strictEqual(byUrl.get(`${testRealm}2.json`), 'update');
      assert.strictEqual(byUrl.get(`${testRealm}3.json`), 'update');
      assert.strictEqual(mergedArgs.changes.length, 3, 'URLs are deduped');
      assert.strictEqual(
        mergedArgs.coalescedPublishes,
        1,
        'the merged job counts the publish folded into it',
      );
    });

    test('a pending join accumulates the coalesced-publish count across merges', function (assert) {
      let existing = prerenderHtmlArgs({
        spawningIndexPasses: passes(100),
        spawningJobId: 100,
        coalescedPublishes: 2,
      });
      let incoming = prerenderHtmlArgs({
        spawningIndexPasses: passes(200),
        spawningJobId: 200,
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          candidates: [candidate(42, existing)],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
      assert.strictEqual(
        mergedArgs.coalescedPublishes,
        3,
        'earlier merges stay counted when another publish folds in',
      );
    });

    test('a pending merge keeps update over a later delete: the visit consults disk truth', function (assert) {
      // The render of an update-tagged URL whose file is gone writes
      // nothing, so the up-front tombstone lands the deletion anyway —
      // keeping 'update' is safe in both merge directions.
      let existing = prerenderHtmlArgs({
        changes: [{ url: `${testRealm}1.json`, operation: 'update' }],
        spawningIndexPasses: passes(100),
        loaderEpoch: 'epoch-1',
        spawningJobId: 100,
      });
      let incoming = prerenderHtmlArgs({
        changes: [{ url: `${testRealm}1.json`, operation: 'delete' }],
        spawningIndexPasses: passes(200),
        loaderEpoch: 'epoch-1',
        spawningJobId: 200,
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming, { priority: 0, timeout: 300 }),
          candidates: [candidate(42, existing, { priority: 0, timeout: 300 })],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
      assert.deepEqual(
        mergedArgs.changes,
        [{ url: `${testRealm}1.json`, operation: 'update' }],
        'the merged job visits the URL and lets the missing file tombstone it',
      );
      assert.deepEqual(
        mergedArgs.spawningIndexPasses,
        passes(100, 200),
        'the merged job still waits on both spawning passes',
      );
    });

    test('a pending merge preserves the pre-warm bit with OR semantics', function (assert) {
      // A from-scratch-spawned publish (preWarm) merged with incremental-
      // spawned work must keep the sweep; direction must not matter.
      for (let [existingPreWarm, incomingPreWarm] of [
        [true, false],
        [false, true],
        [true, true],
      ] as const) {
        let existing = prerenderHtmlArgs({ preWarm: existingPreWarm });
        let incoming = prerenderHtmlArgs({ preWarm: incomingPreWarm });
        let decision = coalesce(
          context({
            incoming: spec(incoming),
            candidates: [candidate(42, existing)],
          }),
        );
        assert.strictEqual(decision.type, 'join');
        if (decision.type !== 'join') {
          throw new Error('expected a join decision');
        }
        let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
        assert.true(
          mergedArgs.preWarm,
          `pre-warm survives merging preWarm=${existingPreWarm} with preWarm=${incomingPreWarm}`,
        );
      }
    });

    test('a pending merge of two incremental-spawned publishes stays pre-warm-free', function (assert) {
      let existing = prerenderHtmlArgs({ preWarm: false });
      let incoming = prerenderHtmlArgs({ preWarm: false });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          candidates: [candidate(42, existing)],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
      assert.false(
        mergedArgs.preWarm,
        'merging two incremental spawns never conjures a realm-wide sweep',
      );
    });

    test('joins a pending job with only priority/timeout when args are unparseable', function (assert) {
      let decision = coalesce(
        context({
          incoming: spec(prerenderHtmlArgs(), { priority: 9 }),
          candidates: [candidate(7, { bogus: true })],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      assert.strictEqual(decision.jobId, 7);
      assert.strictEqual(decision.update?.priority, 9);
      assert.strictEqual(
        decision.update?.args,
        undefined,
        'unparseable args are left untouched',
      );
    });

    test('joins an in-flight job that already waits on the incoming spawning pass and covers its changes', function (assert) {
      let inFlight = prerenderHtmlArgs({
        changes: [
          { url: `${testRealm}1.json`, operation: 'update' },
          { url: `${testRealm}2.json`, operation: 'update' },
        ],
        spawningIndexPasses: passes(100, 200),
      });
      let incoming = prerenderHtmlArgs({
        changes: [{ url: `${testRealm}1.json`, operation: 'update' }],
        spawningIndexPasses: passes(200),
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          inFlightCandidates: [candidate(9, inFlight)],
        }),
      );
      assert.deepEqual(decision, { type: 'join', jobId: 9 });
    });

    test('a merged job announces when either publish does', function (assert) {
      for (let [existingAnnounces, incomingAnnounces, merged] of [
        [true, false, true],
        [false, true, true],
        [false, false, false],
      ]) {
        let decision = coalesce(
          context({
            incoming: spec(prerenderHtmlArgs({ announce: incomingAnnounces })),
            candidates: [
              candidate(42, prerenderHtmlArgs({ announce: existingAnnounces })),
            ],
          }),
        );
        if (decision.type !== 'join') {
          throw new Error('expected a join decision');
        }
        assert.strictEqual(
          (decision.update?.args as PrerenderHtmlArgs).announce,
          merged,
          `existing ${existingAnnounces}, incoming ${incomingAnnounces}`,
        );
      }
    });

    test('a job enqueued without the announce flag announces', function (assert) {
      let { announce: _announce, ...withoutFlag } = prerenderHtmlArgs();
      let decision = coalesce(
        context({
          incoming: spec(prerenderHtmlArgs({ announce: false })),
          candidates: [candidate(42, withoutFlag)],
        }),
      );
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      assert.true((decision.update?.args as PrerenderHtmlArgs).announce);
    });

    test('an announcing publish does not ride on an in-flight job that announces nothing', function (assert) {
      let inFlight = prerenderHtmlArgs({
        spawningIndexPasses: passes(100, 200),
        announce: false,
      });
      let announcing = coalesce(
        context({
          incoming: spec(
            prerenderHtmlArgs({ spawningIndexPasses: passes(200) }),
          ),
          inFlightCandidates: [candidate(9, inFlight)],
        }),
      );
      assert.deepEqual(announcing, { type: 'insert' });
      let silent = coalesce(
        context({
          incoming: spec(
            prerenderHtmlArgs({
              spawningIndexPasses: passes(200),
              announce: false,
            }),
          ),
          inFlightCandidates: [candidate(9, inFlight)],
        }),
      );
      assert.deepEqual(
        silent,
        { type: 'join', jobId: 9 },
        'a publish that announces nothing still rides on it',
      );
    });

    test('inserts rather than joining an in-flight job that does not wait on the incoming spawning pass', function (assert) {
      // The running job may already be past its wait, so it cannot be relied
      // on to render after a pass it never waited for.
      let inFlight = prerenderHtmlArgs({ spawningIndexPasses: passes(100) });
      let incoming = prerenderHtmlArgs({
        spawningIndexPasses: passes(100, 200),
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          inFlightCandidates: [candidate(9, inFlight)],
        }),
      );
      assert.deepEqual(decision, { type: 'insert' });
    });

    test('a repair from committed state joins an in-flight repair at an equal-or-newer generation only', function (assert) {
      let repair = (generation: number) =>
        prerenderHtmlArgs({ spawningIndexPasses: [], generation });
      assert.deepEqual(
        coalesce(
          context({
            incoming: spec(repair(5)),
            inFlightCandidates: [candidate(9, repair(5))],
          }),
        ),
        { type: 'join', jobId: 9 },
        'an in-flight repair at the same committed generation covers it',
      );
      assert.deepEqual(
        coalesce(
          context({
            incoming: spec(repair(5)),
            inFlightCandidates: [candidate(9, repair(4))],
          }),
        ),
        { type: 'insert' },
        'an in-flight repair from older committed state does not',
      );
      assert.deepEqual(
        coalesce(
          context({
            incoming: spec(repair(5)),
            inFlightCandidates: [
              candidate(
                9,
                prerenderHtmlArgs({ spawningIndexPasses: passes(100) }),
              ),
            ],
          }),
        ),
        { type: 'insert' },
        'nor does an in-flight spawned job, which may already have read the generations it stamps',
      );
    });

    test('a repair and a spawned job under different loader epochs stay separate jobs', function (assert) {
      // Which epoch is the newer depends on whether the spawning pass
      // committed before the state the repair read, which the coalescer cannot
      // see. A merged job rendering under the older one keeps a stale module
      // cache in every tab it reuses, so the two run one after the other.
      let spawned = prerenderHtmlArgs({
        spawningIndexPasses: passes(300),
        generation: 3,
        loaderEpoch: 'epoch-3',
      });
      let repair = prerenderHtmlArgs({
        spawningIndexPasses: [],
        generation: 5,
        loaderEpoch: 'epoch-5',
      });
      for (let [existing, incoming] of [
        [spawned, repair],
        [repair, spawned],
      ]) {
        assert.deepEqual(
          coalesce(
            context({
              incoming: spec(incoming),
              candidates: [candidate(11, existing)],
            }),
          ),
          { type: 'insert' },
        );
      }
    });

    test('a repair and a spawned job under the same loader epoch merge, and the merged job still waits on the spawning pass', function (assert) {
      let existing = prerenderHtmlArgs({
        spawningIndexPasses: passes(300),
        generation: 3,
        loaderEpoch: 'epoch-a',
        spawningJobId: 300,
      });
      let incoming = prerenderHtmlArgs({
        spawningIndexPasses: [],
        generation: 5,
        loaderEpoch: 'epoch-a',
        spawningJobId: 400,
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          candidates: [candidate(11, existing)],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
      assert.deepEqual(mergedArgs.spawningIndexPasses, passes(300));
      assert.strictEqual(mergedArgs.loaderEpoch, 'epoch-a');
    });

    test('a pending job from a worker predating spawning passes is never merged into', function (assert) {
      // It names its spawning pass only by generation. Merged into a job that
      // waits on passes, its URLs could render before that pass commits.
      let legacy = {
        realmURL: testRealm,
        realmUsername: 'test_realm',
        changes: [{ url: `${testRealm}1.json`, operation: 'update' }],
        generation: 4,
        loaderEpoch: 'epoch-a',
        spawningJobId: 90,
        coalescedPublishes: null,
        preWarm: false,
      };
      assert.deepEqual(
        coalesce(
          context({
            incoming: spec(prerenderHtmlArgs()),
            candidates: [candidate(11, legacy)],
          }),
        ),
        { type: 'insert' },
        'a new publish does not fold into it',
      );
      assert.deepEqual(
        coalesce(
          context({
            incoming: spec(legacy),
            candidates: [candidate(11, prerenderHtmlArgs())],
          }),
        ),
        { type: 'insert' },
        'nor does it fold into a new pending job',
      );
    });

    test('an in-flight join is keyed on the pass, not the job: a rerun of the same job does not join', function (assert) {
      // A job whose reservation expired runs again under the same id with a
      // new pass. The running job may already have seen the first pass commit
      // and released its visits, so it cannot cover the rerun's.
      let inFlight = prerenderHtmlArgs({
        spawningIndexPasses: [
          { jobId: 100, passId: 'first-attempt', reservationId: null },
        ],
      });
      let incoming = prerenderHtmlArgs({
        spawningIndexPasses: [
          { jobId: 100, passId: 'second-attempt', reservationId: null },
        ],
      });
      assert.deepEqual(
        coalesce(
          context({
            incoming: spec(incoming),
            inFlightCandidates: [candidate(9, inFlight)],
          }),
        ),
        { type: 'insert' },
      );
    });

    test('two pending repairs from committed state keep the newer generation’s epoch', function (assert) {
      let existing = prerenderHtmlArgs({
        spawningIndexPasses: [],
        generation: 6,
        loaderEpoch: 'epoch-new',
        spawningJobId: 300,
      });
      let incoming = prerenderHtmlArgs({
        spawningIndexPasses: [],
        generation: 5,
        loaderEpoch: 'epoch-old',
        spawningJobId: 400,
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          candidates: [candidate(11, existing)],
        }),
      );
      assert.strictEqual(decision.type, 'join');
      if (decision.type !== 'join') {
        throw new Error('expected a join decision');
      }
      let mergedArgs = decision.update?.args as PrerenderHtmlArgs;
      assert.strictEqual(mergedArgs.generation, 6);
      assert.strictEqual(
        mergedArgs.loaderEpoch,
        'epoch-new',
        'the loader epoch stays with the newest generation',
      );
      assert.strictEqual(
        mergedArgs.spawningJobId,
        300,
        'correlation stays with the newest generation too',
      );
    });

    test('inserts rather than joining an in-flight job whose loader epoch differs', function (assert) {
      let inFlight = prerenderHtmlArgs({ loaderEpoch: 'epoch-a' });
      let incoming = prerenderHtmlArgs({ loaderEpoch: 'epoch-b' });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          inFlightCandidates: [candidate(9, inFlight)],
        }),
      );
      assert.deepEqual(decision, { type: 'insert' });
    });

    test('inserts rather than joining an in-flight job whose operations differ', function (assert) {
      let inFlight = prerenderHtmlArgs({
        changes: [{ url: `${testRealm}1.json`, operation: 'update' }],
      });
      let incoming = prerenderHtmlArgs({
        changes: [{ url: `${testRealm}1.json`, operation: 'delete' }],
      });
      let decision = coalesce(
        context({
          incoming: spec(incoming),
          inFlightCandidates: [candidate(9, inFlight)],
        }),
      );
      assert.deepEqual(decision, { type: 'insert' });
    });
  });

  // Prerender-html normally floors one tier below its initiator so a worker
  // pool that floors at the indexing tier reserves itself to indexing and
  // never carries a render sweep (see queue.ts and the user-index lane in
  // worker-manager). The two initiator tiers mirror each other. The sole
  // co-equal case is a publish-awaited render (a publish blocks on its HTML).
  // Guard both the gap and the exception so neither drifts.
  module('priority tiers', function () {
    test('prerender-html floors strictly below its initiator in both tiers', function (assert) {
      assert.ok(
        userInitiatedPrerenderHtmlPriority < userInitiatedPriority,
        'user-initiated prerender-html floors below user-initiated indexing',
      );
      assert.ok(
        systemInitiatedPrerenderHtmlPriority < systemInitiatedPriority,
        'system-initiated prerender-html floors below system-initiated indexing',
      );
    });

    test('user-initiated prerender-html outranks every system-initiated job', function (assert) {
      // The high-priority pool floors at the user prerender-html tier;
      // keeping that tier above every system tier is what lets a floor-9 pool
      // serve user renders while excluding system indexing (1) and system
      // renders (0). (The all-priority pool still serves user renders too;
      // this is about which pools the floor lets in, not exclusivity.)
      assert.ok(
        userInitiatedPrerenderHtmlPriority > systemInitiatedPriority,
        'user-initiated prerender-html floors above system-initiated indexing',
      );
    });

    test('prerenderHtmlPriority maps an index pass to the render tier one notch below it', function (assert) {
      assert.strictEqual(
        prerenderHtmlPriority(userInitiatedPriority),
        userInitiatedPrerenderHtmlPriority,
        'a user-initiated index pass spawns user-initiated prerender-html',
      );
      assert.strictEqual(
        prerenderHtmlPriority(systemInitiatedPriority),
        systemInitiatedPrerenderHtmlPriority,
        'a system-initiated index pass spawns system-initiated prerender-html',
      );
    });

    test('a publish-awaited render runs co-equal with indexing, but only for user work', function (assert) {
      assert.strictEqual(
        prerenderHtmlPriority(userInitiatedPriority, {
          awaitedByPublish: true,
        }),
        userInitiatedPriority,
        'a publish-awaited user render is lifted to the indexing tier',
      );
      assert.strictEqual(
        prerenderHtmlPriority(userInitiatedPriority, {
          awaitedByPublish: false,
        }),
        userInitiatedPrerenderHtmlPriority,
        'a non-publish user render stays one tier below indexing',
      );
      assert.strictEqual(
        prerenderHtmlPriority(systemInitiatedPriority, {
          awaitedByPublish: true,
        }),
        systemInitiatedPrerenderHtmlPriority,
        'the publish exception never lifts system-initiated work',
      );
    });

    // Guards the hop that actually delivers the priority: enqueuePrerenderHtmlJob
    // must thread awaitedByPublish into prerenderHtmlPriority. A stub publisher
    // captures the enqueued spec, so this needs no DB.
    test('enqueuePrerenderHtmlJob prices the render from its publish flag', async function (assert) {
      let enqueueArgs = (
        overrides: Partial<PrerenderHtmlEnqueueArgs>,
      ): PrerenderHtmlEnqueueArgs => ({
        realmURL: testRealm,
        realmUsername: 'test_realm',
        changes: [{ url: `${testRealm}1.json`, operation: 'update' }],
        spawningIndexPasses: passes(100),
        generation: 1,
        loaderEpoch: 'epoch-a',
        spawningJobId: 100,
        spawningPriority: userInitiatedPriority,
        timeoutSec: 60,
        preWarm: false,
        ...overrides,
      });
      let captured: { priority?: number } | undefined;
      let stubPublisher = {
        publish: (spec: { priority?: number }) => {
          captured = spec;
          return Promise.resolve(undefined);
        },
        destroy: () => Promise.resolve(),
      } as unknown as QueuePublisher;

      await enqueuePrerenderHtmlJob(
        stubPublisher,
        enqueueArgs({ awaitedByPublish: true }),
      );
      assert.strictEqual(
        captured?.priority,
        userInitiatedPriority,
        'a publish-awaited render is enqueued co-equal with indexing',
      );

      await enqueuePrerenderHtmlJob(
        stubPublisher,
        enqueueArgs({ awaitedByPublish: false }),
      );
      assert.strictEqual(
        captured?.priority,
        userInitiatedPrerenderHtmlPriority,
        'an ordinary user render is enqueued one tier below indexing',
      );
    });
  });

  module('index pass fan-out', function (hooks) {
    let adapter: PgAdapter;
    let indexWriter: IndexWriter;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      indexWriter = new IndexWriter(adapter);
    });

    hooks.afterEach(async function () {
      await closeTestPgAdapter(adapter);
    });

    const url = (name: string) => `${testRealm}${name}.json`;
    const urls = (...names: string[]) => names.map(url).sort();

    async function indexRow(name: string, deps: string[]) {
      await adapter.execute(
        `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, deps)
         VALUES ($1, $1, $2, 'instance', 1, $3)`,
        { bind: [url(name), testRealm, JSON.stringify(deps.map(url))] },
      );
    }

    async function htmlRow(name: string, deps: string[]) {
      await adapter.execute(
        `INSERT INTO prerendered_html (url, file_alias, realm_url, type, generation, deps)
         VALUES ($1, $1, $2, 'instance', 1, $3)`,
        { bind: [url(name), testRealm, JSON.stringify(deps.map(url))] },
      );
    }

    // `hub` is the edited card. Index edges (`boxel_index.deps`) record what
    // a card's search document read; render edges (`prerendered_html.deps`)
    // record what only its formatted HTML read.
    async function seedGraph() {
      await adapter.execute(
        `INSERT INTO realm_generations (realm_url, current_generation, loader_epoch)
         VALUES ($1, 1, 'epoch-a')`,
        { bind: [testRealm] },
      );
      await indexRow('hub', []);
      await htmlRow('hub', []);
      // Links the hub in its data.
      await indexRow('linker', ['hub']);
      await htmlRow('linker', ['hub']);
      // Links the linker in its data.
      await indexRow('linker-of-linker', ['linker']);
      await htmlRow('linker-of-linker', ['linker']);
      // Shows the hub in its HTML only.
      await indexRow('renderer', []);
      await htmlRow('renderer', ['hub']);
      // Shows the renderer in its HTML only.
      await indexRow('renderer-of-renderer', []);
      await htmlRow('renderer-of-renderer', ['renderer']);
      // Links the renderer in its data, but the renderer's own data never
      // read the hub, so nothing this card's search document holds moved.
      await indexRow('linker-of-renderer', ['renderer']);
      await htmlRow('linker-of-renderer', ['renderer']);
      await indexRow('unrelated', []);
      await htmlRow('unrelated', []);
    }

    async function pendingURLs() {
      let rows = (await adapter.execute(
        `SELECT url FROM boxel_index_pending WHERE realm_url = $1`,
        { bind: [testRealm] },
      )) as { url: string }[];
      return rows.map((row) => row.url).sort();
    }

    test('a split pass visits index-edge dependents and leaves render-only dependents to the HTML job', async function (assert) {
      await seedGraph();
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        new VirtualNetwork(),
        undefined,
        { splitPrerenderHtml: true },
      );
      await batch.invalidate([new URL(url('hub'))]);

      assert.deepEqual(
        batch.invalidations.sort(),
        urls('hub', 'linker', 'linker-of-linker'),
        'the index pass visits the edited card and what reaches it through index edges',
      );
      assert.deepEqual(
        batch.renderOnlyInvalidations.sort(),
        urls('linker-of-renderer', 'renderer', 'renderer-of-renderer'),
        'what reaches the edited card only through a render edge is left to the HTML job',
      );
      assert.deepEqual(
        await pendingURLs(),
        urls('hub', 'linker', 'linker-of-linker'),
        'the pass tombstones only the rows it will visit',
      );

      await batch.done();
      let [commit] = (await adapter.execute(
        `SELECT urls, render_only_urls FROM realm_index_commits
          WHERE realm_url = $1 AND generation = $2`,
        { bind: [testRealm, batch.committedGeneration] },
      )) as { urls: string[] | null; render_only_urls: string[] | null }[];
      assert.deepEqual(
        commit,
        {
          urls: urls('hub', 'linker', 'linker-of-linker'),
          render_only_urls: urls(
            'linker-of-renderer',
            'renderer',
            'renderer-of-renderer',
          ),
        },
        "the commit's ledger row lists both the rows it promoted and the render-only rows it restamped",
      );
      let rows = (await adapter.execute(
        `SELECT url, generation, indexed_at, is_deleted FROM boxel_index
          WHERE realm_url = $1 AND url = ANY($2)`,
        {
          bind: [
            testRealm,
            urls('renderer', 'renderer-of-renderer', 'unrelated'),
          ],
        },
      )) as {
        url: string;
        generation: number;
        indexed_at: string | number | null;
        is_deleted: boolean | null;
      }[];
      let byURL = new Map(rows.map((row) => [row.url, row]));
      for (let name of ['renderer', 'renderer-of-renderer']) {
        let row = byURL.get(url(name));
        assert.strictEqual(
          row?.generation,
          batch.committedGeneration,
          `${name}'s index row carries the pass's generation, so the HTML reconcile sweep can still repair it`,
        );
        assert.notEqual(
          row?.indexed_at,
          null,
          `${name}'s index row carries a fresh indexed_at, so card+json validators move`,
        );
        assert.notOk(row?.is_deleted, `${name}'s index row stays live`);
      }
      assert.strictEqual(
        byURL.get(url('unrelated'))?.generation,
        1,
        'a card outside the fan-out is untouched',
      );
      assert.strictEqual(
        byURL.get(url('unrelated'))?.indexed_at,
        null,
        'a card outside the fan-out keeps its indexed_at',
      );
    });

    test('a dependent with both an index edge and a render edge is visited', async function (assert) {
      await seedGraph();
      await indexRow('both', ['hub']);
      await htmlRow('both', ['hub', 'renderer']);
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        new VirtualNetwork(),
        undefined,
        { splitPrerenderHtml: true },
      );
      await batch.invalidate([new URL(url('hub'))]);

      assert.true(
        batch.invalidations.includes(url('both')),
        'the index edge puts the card in the visit set',
      );
      assert.false(
        batch.renderOnlyInvalidations.includes(url('both')),
        'a visited card is not also handed over as render-only',
      );
    });

    test('a fused pass visits every dependent, since its visits render the HTML inline', async function (assert) {
      await seedGraph();
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        new VirtualNetwork(),
        undefined,
        { splitPrerenderHtml: false },
      );
      await batch.invalidate([new URL(url('hub'))]);

      assert.deepEqual(
        batch.invalidations.sort(),
        urls(
          'hub',
          'linker',
          'linker-of-linker',
          'linker-of-renderer',
          'renderer',
          'renderer-of-renderer',
        ),
        'every card reachable through either edge kind is visited',
      );
      assert.deepEqual(
        batch.renderOnlyInvalidations,
        [],
        'nothing is left to a separate HTML job',
      );
    });

    // A realm of cards that nothing links, and its realm.json, whose index
    // row holds `rules` as the realm's routing rules.
    async function seedRealmWithRoutes(rules: unknown[]) {
      await adapter.execute(
        `INSERT INTO realm_generations (realm_url, current_generation, loader_epoch)
         VALUES ($1, 1, 'epoch-a')`,
        { bind: [testRealm] },
      );
      for (let name of [
        'edited-1',
        'edited-2',
        'edited-3',
        'edited-4',
        'page-a',
        'page-b',
      ]) {
        await indexRow(name, []);
        await htmlRow(name, []);
      }
      await adapter.execute(
        `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, deps, search_doc)
         VALUES ($1, $2, $3, 'instance', 1, '[]', $4)`,
        {
          bind: [
            url('realm'),
            `${testRealm}realm`,
            testRealm,
            JSON.stringify({ hostRoutingRules: rules }),
          ],
        },
      );
    }

    // Stands in for the HTML job: the stored HTML of `name` catches up with
    // its index row. `readsRoutes` is whether the render gave a link its
    // address, and so recorded its read of the realm's routes.
    async function storeHTMLOf(name: string, readsRoutes = false) {
      await adapter.execute(
        `INSERT INTO prerendered_html (url, file_alias, realm_url, type, generation, deps)
         SELECT url, file_alias, realm_url, type, generation, $3 FROM boxel_index
          WHERE realm_url = $1 AND url = $2
         ON CONFLICT (url, realm_url, type)
         DO UPDATE SET generation = EXCLUDED.generation, deps = EXCLUDED.deps`,
        {
          bind: [
            testRealm,
            url(name),
            JSON.stringify(readsRoutes ? [hostRoutesReadURL(testRealm)] : []),
          ],
        },
      );
    }

    async function setRoutingRules(rules: unknown[]) {
      await adapter.execute(
        `UPDATE boxel_index SET search_doc = $1 WHERE realm_url = $2 AND url = $3`,
        {
          bind: [
            JSON.stringify({ hostRoutingRules: rules }),
            testRealm,
            url('realm'),
          ],
        },
      );
    }

    // One pass that edits the card `name`, and commits with the routes of
    // the realm.json the index holds.
    async function commitEditOf(
      name: string,
      opts: { splitPrerenderHtml: boolean } = { splitPrerenderHtml: true },
    ) {
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        new VirtualNetwork(),
        undefined,
        opts,
      );
      await batch.invalidate([new URL(url(name))]);
      await batch.done({ readHostRouteTypes: async () => new Map() });
      return batch;
    }

    async function indexGenerationOf(name: string) {
      let [row] = (await adapter.execute(
        `SELECT generation FROM boxel_index WHERE realm_url = $1 AND url = $2`,
        { bind: [testRealm, url(name)] },
      )) as { generation: number }[];
      return row?.generation;
    }

    const postsRoute = { path: '/posts/:slug', card: './Post/:slug' };
    const pagesRoute = { path: '/pages/:slug', card: './Page/:slug' };

    test('a commit that changes the host routes hands the rows that read the routes to the HTML job', async function (assert) {
      await seedRealmWithRoutes([postsRoute]);
      // The HTML job has rendered the realm, and only page-a has a link.
      await storeHTMLOf('realm');
      await storeHTMLOf('page-a', true);

      let first = await commitEditOf('edited-1');
      assert.deepEqual(
        first.renderAgainAtCommit,
        urls('page-a'),
        'the first commit that stores routes renders only the row that read the routes again',
      );
      assert.strictEqual(
        await indexGenerationOf('page-a'),
        first.committedGeneration,
        "that row carries the commit's generation, so the HTML reconcile sweep can still repair it",
      );
      let [commit] = (await adapter.execute(
        `SELECT render_only_urls FROM realm_index_commits
          WHERE realm_url = $1 AND generation = $2`,
        { bind: [testRealm, first.committedGeneration] },
      )) as { render_only_urls: string[] | null }[];
      assert.deepEqual(
        commit.render_only_urls,
        urls('page-a'),
        "the commit's ledger row lists the row it restamped",
      );
      assert.strictEqual(
        await indexGenerationOf('page-b'),
        1,
        'a row with no link is untouched',
      );

      await storeHTMLOf('page-a', true);
      let second = await commitEditOf('edited-2');
      assert.deepEqual(
        second.renderAgainAtCommit,
        [],
        'a commit that stores the same routes renders nothing again',
      );
      assert.strictEqual(
        await indexGenerationOf('page-a'),
        first.committedGeneration,
        'a row outside that commit is untouched',
      );

      // page-b is edited, and its HTML job has not stored its HTML, so
      // nothing says yet whether it has a link.
      await adapter.execute(
        `UPDATE boxel_index SET generation = generation + 1
          WHERE realm_url = $1 AND url = $2`,
        { bind: [testRealm, url('page-b')] },
      );
      await setRoutingRules([postsRoute, pagesRoute]);
      let third = await commitEditOf('edited-3');
      assert.deepEqual(
        third.renderAgainAtCommit.sort(),
        urls('page-a', 'page-b'),
        'a row whose HTML job has not stored its HTML is rendered again too: the job may have read the routes before the commit',
      );
      assert.strictEqual(
        await indexGenerationOf('edited-4'),
        1,
        'a row with stored HTML and no link is still untouched',
      );
    });

    test('a fused pass that changes the host routes hands nothing to an HTML job', async function (assert) {
      await seedRealmWithRoutes([postsRoute]);

      let batch = await commitEditOf('edited-1', { splitPrerenderHtml: false });
      assert.deepEqual(
        batch.renderAgainAtCommit,
        [],
        'there is no HTML job to render the rows',
      );
      assert.deepEqual(batch.renderOnlyInvalidations, []);
      assert.strictEqual(
        await indexGenerationOf('page-a'),
        1,
        'no row is restamped',
      );
    });
  });

  module('prerenderHtmlOnly batch', function (hooks) {
    let adapter: PgAdapter;
    let indexWriter: IndexWriter;
    let virtualNetwork: VirtualNetwork;
    let jobCounter = 1000;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      indexWriter = new IndexWriter(adapter);
      virtualNetwork = new VirtualNetwork();
    });

    hooks.afterEach(async function () {
      await closeTestPgAdapter(adapter);
    });

    function jobInfo() {
      return {
        jobId: jobCounter++,
        reservationId: 1,
        priority: 0,
        queueWaitMs: null,
        concurrencyGroup: null,
        laneFamily: null,
      };
    }

    // Commits `generation` as the realm's generation, standing in for the
    // index pass that spawned the prerender-html job. With no index row for
    // the URLs these tests write, every row the job stamps takes it.
    async function setRealmGeneration(generation: number) {
      await adapter.execute(
        `INSERT INTO realm_generations (realm_url, current_generation, loader_epoch)
         VALUES ($1, $2, '0')
         ON CONFLICT (realm_url) DO UPDATE SET current_generation = EXCLUDED.current_generation`,
        { bind: [testRealm, generation] },
      );
    }

    // A prerender-html batch whose rows are stamped at `generation`, the way
    // the job's batch is once its spawning passes have committed.
    async function makeBatch(generation: number, info = jobInfo()) {
      await setRealmGeneration(generation);
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        info,
        { prerenderHtmlOnly: true },
      );
      await batch.adoptIndexGenerations([]);
      return batch;
    }

    type PassAtArgs = Omit<
      Parameters<typeof runPrerenderHtmlPass>[0],
      'spawningIndexPasses' | 'generation'
    > & { generation: number };

    // Runs the pass the way the job runs it once the index pass that spawned
    // it has committed `generation`.
    async function runPassAt({ generation, ...args }: PassAtArgs) {
      await setRealmGeneration(generation);
      return await runPrerenderHtmlPass({
        ...args,
        spawningIndexPasses: [],
        generation,
      });
    }

    async function writeInstance(
      generation: number,
      url: string,
      html: string,
      opts: {
        deps?: string[];
        info?: ReturnType<typeof jobInfo>;
        diagnostics?: Diagnostics;
      } = {},
    ) {
      let batch = await makeBatch(generation, opts.info);
      await batch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await batch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance',
        isolatedHtml: html,
        deps: opts.deps ?? [],
        ...(opts.diagnostics ? { diagnostics: opts.diagnostics } : {}),
      });
      await batch.done();
    }

    async function productionRow(url: string, type = 'instance') {
      let rows = (await adapter.execute(
        `SELECT * FROM prerendered_html WHERE url = $1 AND type = $2`,
        { bind: [url, type] },
      )) as {
        isolated_html: string | null;
        generation: number;
        is_deleted: boolean | null;
        error_doc: {
          message?: string;
          diagnostics?: Record<string, unknown>;
          visitRequestFailure?: boolean;
          consecutiveVisitFailures?: number;
        } | null;
        deps: string[] | null;
        last_known_good_deps: string[] | null;
        diagnostics: Record<string, unknown> | null;
      }[];
      return rows[0];
    }

    // Every live row on either channel carries the write-side stamps in its
    // `diagnostics` column (see `Diagnostics`). Assert they are there,
    // then return the rest of the blob so a render-side assertion can compare
    // exactly what the render produced. Not for `error_doc.diagnostics`: that
    // mirror carries the render's own diagnostics only.
    function withoutWriteSideStamps(
      diagnostics: Record<string, unknown> | null | undefined,
      label: string,
      assert: Assert,
    ): Record<string, unknown> {
      assert.ok(diagnostics, `${label} carries a diagnostics blob`);
      let rest: Record<string, unknown> = { ...(diagnostics ?? {}) };
      for (let key of ['invalidationId', 'passId', 'indexedAt', 'writeSeq']) {
        assert.notStrictEqual(
          rest[key],
          undefined,
          `${label} is stamped with ${key}`,
        );
        delete rest[key];
      }
      return rest;
    }

    function stubReader(contents: Map<string, string>): Reader {
      return {
        async readFile(url: URL) {
          let content = contents.get(url.href);
          if (content === undefined) {
            return undefined;
          }
          return { content, lastModified: 0, path: url.href };
        },
        async readStream() {
          return undefined;
        },
        async mtimes() {
          return {};
        },
      };
    }

    test('a render records the URL it was made against, and a failed render keeps the URL of the HTML it keeps', async function (assert) {
      let url = `${testRealm}rendered-against.json`;
      let renderedAgainst = async () =>
        (
          (await adapter.execute(
            `SELECT rendered_against_url FROM prerendered_html WHERE url = $1 AND type = 'instance'`,
            { bind: [url] },
          )) as { rendered_against_url: string | null }[]
        )[0]?.rendered_against_url;

      await writeInstance(1, url, '<div>good</div>');
      assert.strictEqual(
        await renderedAgainst(),
        testRealm,
        "a render records the realm's URL",
      );

      // The kept render was made against another URL, as it is once renders
      // are made against a canonical host URL.
      let hostURL = 'https://site.example.test/';
      await adapter.execute(
        `UPDATE prerendered_html SET rendered_against_url = $1 WHERE url = $2`,
        { bind: [hostURL, url] },
      );
      let batch = await makeBatch(2);
      await batch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await batch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance-error',
        error: { message: 'boom', status: 500, additionalErrors: null },
      } as any);
      await batch.done();

      let row = await productionRow(url);
      assert.strictEqual(
        row.isolated_html,
        '<div>good</div>',
        'the failed render keeps the earlier HTML',
      );
      assert.strictEqual(
        await renderedAgainst(),
        hostURL,
        'and the URL that HTML was rendered against',
      );
    });

    // Withholding a stale-shell failure has to happen on THIS channel as well
    // as on `boxel_index`, because `effectiveHasError()` is
    // `COALESCE(i.has_error, FALSE) OR (ph.error_doc IS NOT NULL AND
    // ph.generation >= i.generation)` — a current error doc here makes the row
    // read as errored whatever the index channel says, and `effectiveErrorDoc()`
    // then serves this column. Postgres uses the split channel by default, so a
    // suppression that covered only the index channel would be inert in
    // production.
    module('withholding a stale-shell failure', function () {
      async function writeError(
        generation: number,
        url: string,
        opts: { diagnostics?: Diagnostics; message?: string } = {},
      ) {
        let batch = await makeBatch(generation);
        await batch.seedPrerenderedHtmlInvalidations([
          { url, operation: 'update' },
        ]);
        await batch.updatePrerenderedHtmlEntry(new URL(url), {
          type: 'instance-error',
          error: {
            message: opts.message ?? 'has no exported member',
            status: 500,
            additionalErrors: null,
          },
          ...(opts.diagnostics ? { diagnostics: opts.diagnostics } : {}),
        } as any);
        await batch.done();
      }

      test('a covered verdict keeps the published render and writes no error', async function (assert) {
        let url = `${testRealm}withheld.json`;
        await writeInstance(1, url, '<div>good</div>');

        await writeError(2, url, {
          diagnostics: { staleShellFailure: ['instance'] } as Diagnostics,
        });

        let row = await productionRow(url);
        assert.strictEqual(
          row.error_doc,
          null,
          'no error doc, so `effectiveHasError` does not see a current render error',
        );
        assert.strictEqual(
          row.isolated_html,
          '<div>good</div>',
          'and the last good render is still what readers get',
        );
      });

      test('a verdict naming another row does not withhold this one', async function (assert) {
        let url = `${testRealm}other-row.json`;
        await writeInstance(1, url, '<div>good</div>');

        // The card render hit the stale bundle; this instance row failed for
        // its own reasons and must stay visible.
        await writeError(2, url, {
          diagnostics: { staleShellFailure: ['file'] } as Diagnostics,
        });

        let row = await productionRow(url);
        assert.ok(
          row.error_doc,
          'the error is published, because the verdict did not cover this row',
        );
      });

      test('an unmarked failure is published as before', async function (assert) {
        let url = `${testRealm}unmarked.json`;
        await writeInstance(1, url, '<div>good</div>');
        await writeError(2, url);

        let row = await productionRow(url);
        assert.ok(
          row.error_doc,
          'absence of a verdict means no verdict, never "withhold"',
        );
      });

      test('a first render has nothing to keep, so its failure surfaces', async function (assert) {
        let url = `${testRealm}brand-new.json`;
        // No prior good render at all — withholding here would leave the row
        // blank rather than protecting anything.
        await writeError(1, url, {
          diagnostics: { staleShellFailure: ['instance'] } as Diagnostics,
        });

        let row = await productionRow(url);
        assert.ok(
          row.error_doc,
          'the failure has to surface somewhere when there is no good content',
        );
      });
    });

    // The gateway-failure twin of the stale-shell suppression above. The
    // write-side mechanism is identical — it reads `diagnostics.gatewayFailure`
    // and withholds on this channel as well as `boxel_index`, because
    // `effectiveHasError()` reads both — so these cases mirror the stale-shell
    // ones, plus one for the re-drive counter that the reconcile sweep keys on.
    module('withholding a gateway failure', function () {
      async function writeError(
        generation: number,
        url: string,
        opts: {
          diagnostics?: Diagnostics;
          message?: string;
          // The marker the fetch boundary stamps on the error itself.
          gatewayFailureMarker?: boolean;
        } = {},
      ) {
        let batch = await makeBatch(generation);
        await batch.seedPrerenderedHtmlInvalidations([
          { url, operation: 'update' },
        ]);
        await batch.updatePrerenderedHtmlEntry(new URL(url), {
          type: 'instance-error',
          error: {
            message: opts.message ?? 'Gateway or network failure',
            status: 502,
            additionalErrors: null,
            ...(opts.gatewayFailureMarker ? { gatewayFailure: true } : {}),
          },
          ...(opts.diagnostics ? { diagnostics: opts.diagnostics } : {}),
        } as any);
        await batch.done();
      }

      test('a withheld gateway failure takes its own lane alone, not the transient one beside it', async function (assert) {
        let url = `${testRealm}gateway-one-lane.json`;
        await writeInstance(1, url, '<div>good</div>');

        await writeError(2, url, {
          diagnostics: { gatewayFailure: ['instance'] } as Diagnostics,
          gatewayFailureMarker: true,
        });

        let row = await productionRow(url);
        let diagnostics = row.diagnostics as Diagnostics | null;
        assert.strictEqual(row.error_doc, null, 'withheld');
        assert.strictEqual(
          diagnostics?.gatewayFailureRenders,
          1,
          'the gateway lane counts it',
        );
        assert.notOk(
          diagnostics?.transientRenderFailure,
          'the transient verdict is not stamped beside it',
        );
      });

      test('a gateway failure with no render to keep is the row’s error, retried by the transient lane', async function (assert) {
        let url = `${testRealm}gateway-nothing-kept.json`;

        await writeError(1, url, {
          diagnostics: { gatewayFailure: ['instance'] } as Diagnostics,
          gatewayFailureMarker: true,
        });

        let row = await productionRow(url);
        assert.ok(row.error_doc, 'with nothing to keep, the failure surfaces');
        assert.true(
          (row.error_doc as Record<string, unknown> | null)?.noGoodRowToKeep,
          'and counts as the row’s error',
        );
        assert.deepEqual(
          (row.diagnostics as Diagnostics | null)?.transientRenderFailure,
          ['instance'],
          'the transient lane, which retries error rows, takes it',
        );
      });

      test('a covered verdict keeps the published render and writes no error', async function (assert) {
        let url = `${testRealm}gateway-withheld.json`;
        await writeInstance(1, url, '<div>good</div>');

        await writeError(2, url, {
          diagnostics: { gatewayFailure: ['instance'] } as Diagnostics,
        });

        let row = await productionRow(url);
        assert.strictEqual(
          row.error_doc,
          null,
          'no error doc, so `effectiveHasError` does not see a current render error',
        );
        assert.strictEqual(
          row.isolated_html,
          '<div>good</div>',
          'and the last good render is still what readers get',
        );
        assert.strictEqual(
          (row.diagnostics as Diagnostics | null)?.gatewayFailureRenders,
          1,
          'the withheld row carries the re-drive counter the reconcile sweep reads',
        );
      });

      test('a verdict naming another row does not withhold this one', async function (assert) {
        let url = `${testRealm}gateway-other-row.json`;
        await writeInstance(1, url, '<div>good</div>');

        // The card render hit a gateway failure; this instance row failed for
        // its own reasons and must stay visible.
        await writeError(2, url, {
          diagnostics: { gatewayFailure: ['file'] } as Diagnostics,
        });

        let row = await productionRow(url);
        assert.ok(
          row.error_doc,
          'the error is published, because the verdict did not cover this row',
        );
      });

      test('an unmarked failure is published as before', async function (assert) {
        let url = `${testRealm}gateway-unmarked.json`;
        await writeInstance(1, url, '<div>good</div>');
        await writeError(2, url);

        let row = await productionRow(url);
        assert.ok(
          row.error_doc,
          'absence of a verdict means no verdict, never "withhold"',
        );
      });

      test('a first render has nothing to keep, so its failure surfaces', async function (assert) {
        let url = `${testRealm}gateway-brand-new.json`;
        // No prior good render at all — withholding here would leave the row
        // blank rather than protecting anything.
        await writeError(1, url, {
          diagnostics: { gatewayFailure: ['instance'] } as Diagnostics,
        });

        let row = await productionRow(url);
        assert.ok(
          row.error_doc,
          'the failure has to surface somewhere when there is no good content',
        );
      });
    });

    test('writes rendered rows and swaps them under the carried generation', async function (assert) {
      let url = `${testRealm}1.json`;
      await writeInstance(5, url, '<h1>v5</h1>');
      let row = await productionRow(url);
      assert.strictEqual(row.isolated_html, '<h1>v5</h1>');
      assert.strictEqual(row.generation, 5);
      assert.false(Boolean(row.is_deleted));
      assert.strictEqual(row.error_doc, null);
    });

    test('the swap is monotonic: an older generation is a no-op, an equal generation is idempotent, a newer generation wins', async function (assert) {
      let url = `${testRealm}1.json`;
      await writeInstance(5, url, '<h1>v5</h1>');

      await writeInstance(4, url, '<h1>zombie v4</h1>');
      let row = await productionRow(url);
      assert.strictEqual(
        row.isolated_html,
        '<h1>v5</h1>',
        'a lower-generation write is rejected per-row',
      );
      assert.strictEqual(row.generation, 5);

      await writeInstance(5, url, '<h1>v5 retry</h1>');
      row = await productionRow(url);
      assert.strictEqual(
        row.isolated_html,
        '<h1>v5 retry</h1>',
        'an equal-generation retry lands',
      );

      await writeInstance(6, url, '<h1>v6</h1>');
      row = await productionRow(url);
      assert.strictEqual(row.isolated_html, '<h1>v6</h1>');
      assert.strictEqual(row.generation, 6);
    });

    test('a newer-generation tombstone survives a zombie older-generation render', async function (assert) {
      let url = `${testRealm}1.json`;
      await writeInstance(5, url, '<h1>v5</h1>');

      let deleteBatch = await makeBatch(6);
      await deleteBatch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'delete' },
      ]);
      await deleteBatch.done();
      let row = await productionRow(url);
      assert.true(Boolean(row.is_deleted), 'the delete tombstones the row');
      assert.strictEqual(row.generation, 6);

      await writeInstance(5, url, '<h1>zombie</h1>');
      row = await productionRow(url);
      assert.true(
        Boolean(row.is_deleted),
        'the tombstone survives the zombie render',
      );
      assert.strictEqual(row.generation, 6);
    });

    test('seeding tombstones every existing production type up front; the visit overwrites survivors', async function (assert) {
      let url = `${testRealm}1.json`;
      let seedBatch = await makeBatch(1);
      await seedBatch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await seedBatch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance',
        isolatedHtml: '<h1>instance</h1>',
        deps: [],
      });
      await seedBatch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'file',
        isolatedHtml: '<h1>file</h1>',
        deps: [],
      });
      await seedBatch.done();

      let batch = await makeBatch(2, jobInfo());
      await batch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      let pendingRows = (await adapter.execute(
        `SELECT type, is_deleted, generation FROM prerendered_html_pending WHERE url = $1 ORDER BY type`,
        { bind: [url] },
      )) as { type: string; is_deleted: boolean; generation: number }[];
      assert.deepEqual(
        pendingRows.map((r) => ({
          type: r.type,
          is_deleted: Boolean(r.is_deleted),
          generation: r.generation,
        })),
        [
          { type: 'file', is_deleted: true, generation: 2 },
          { type: 'instance', is_deleted: true, generation: 2 },
        ],
        'the whole set is tombstoned up front in the pending table',
      );

      await batch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance',
        isolatedHtml: '<h1>instance v2</h1>',
        deps: [],
      });
      await batch.done();

      let instanceRow = await productionRow(url, 'instance');
      assert.strictEqual(instanceRow.isolated_html, '<h1>instance v2</h1>');
      assert.false(Boolean(instanceRow.is_deleted));
      let fileRow = await productionRow(url, 'file');
      assert.true(
        Boolean(fileRow.is_deleted),
        'a type the visit did not overwrite stays tombstoned',
      );
    });

    test('a render error preserves the last-known-good HTML and records the error', async function (assert) {
      let url = `${testRealm}1.json`;
      await writeInstance(1, url, '<h1>good</h1>', {
        deps: [`${testRealm}dep.gts`],
      });

      let batch = await makeBatch(2);
      await batch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await batch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance-error',
        error: {
          message: 'boom',
          status: 500,
          additionalErrors: null,
          deps: [`${testRealm}broken-module`],
        },
      });
      await batch.done();

      let row = await productionRow(url);
      assert.strictEqual(row.generation, 2);
      assert.strictEqual(
        row.isolated_html,
        '<h1>good</h1>',
        'the last-known-good HTML is preserved through the error cycle',
      );
      assert.ok(
        row.last_known_good_deps?.includes(`${testRealm}dep.gts`),
        'last-known-good deps are preserved',
      );
      assert.strictEqual(row.error_doc?.message, 'boom');
      assert.ok(
        row.deps?.includes(`${testRealm}broken-module`),
        "the failing render's own deps join the row deps so fixing one fans out to this row",
      );
      assert.ok(
        row.deps?.includes(`${testRealm}dep.gts`),
        'prior production deps are retained alongside the error deps',
      );
    });

    test('a render error on a URL with no production row lands an error row with empty HTML', async function (assert) {
      let url = `${testRealm}brand-new.json`;
      let batch = await makeBatch(1);
      await batch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await batch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance-error',
        error: { message: 'boom', status: 500, additionalErrors: null },
      });
      await batch.done();

      let row = await productionRow(url);
      assert.strictEqual(row.isolated_html, null);
      assert.strictEqual(row.error_doc?.message, 'boom');
    });

    test('persists the render diagnostics with a rendered row', async function (assert) {
      let url = `${testRealm}1.json`;
      let diagnostics: Diagnostics = {
        prerenderHtmlRequestId: 'render-req-1',
        launchMs: 5,
        renderElapsedMs: 100,
        totalElapsedMs: 105,
        renderFormatsMs: { card: { isolated: 80, fitted: 12 } },
      };
      await writeInstance(1, url, '<h1>v1</h1>', { diagnostics });

      let row = await productionRow(url);
      assert.deepEqual(
        withoutWriteSideStamps(row.diagnostics, 'the rendered row', assert),
        diagnostics as Record<string, unknown>,
        'the render diagnostics ride the row through the swap',
      );
      assert.strictEqual(row.error_doc, null);
    });

    test('a render error persists the failing render diagnostics and mirrors them onto the error doc', async function (assert) {
      let url = `${testRealm}1.json`;
      await writeInstance(1, url, '<h1>good</h1>', {
        diagnostics: {
          prerenderHtmlRequestId: 'good-render',
          renderElapsedMs: 50,
        },
      });

      let failing: Diagnostics = {
        prerenderHtmlRequestId: 'failing-render',
        renderElapsedMs: 30_000,
        renderStage: 'waiting-stability',
      };
      let batch = await makeBatch(2);
      await batch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await batch.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance-error',
        error: { message: 'boom', status: 500, additionalErrors: null },
        diagnostics: failing,
      });
      await batch.done();

      let row = await productionRow(url);
      assert.strictEqual(
        row.isolated_html,
        '<h1>good</h1>',
        'the last-known-good HTML is preserved through the error cycle',
      );
      assert.deepEqual(
        withoutWriteSideStamps(row.diagnostics, 'the error row', assert),
        failing as Record<string, unknown>,
        "the failing render's diagnostics land on the row — not the last-known-good render's",
      );
      assert.deepEqual(
        row.error_doc?.diagnostics,
        failing as Record<string, unknown>,
        'the same payload is mirrored onto the error doc, without the stamps',
      );
    });

    test('a tombstone clears the prior render diagnostics', async function (assert) {
      let url = `${testRealm}1.json`;
      await writeInstance(1, url, '<h1>v1</h1>', {
        diagnostics: { prerenderHtmlRequestId: 'render-req-1' },
      });

      let deleteBatch = await makeBatch(2);
      await deleteBatch.seedPrerenderedHtmlInvalidations([
        { url, operation: 'delete' },
      ]);
      await deleteBatch.done();

      let row = await productionRow(url);
      assert.true(Boolean(row.is_deleted), 'the delete tombstones the row');
      assert.strictEqual(
        row.diagnostics,
        null,
        'the tombstone clears the diagnostics of the render it hides',
      );
    });

    test('the pass persists the visit meta as render diagnostics, keyed by prerenderHtmlRequestId', async function (assert) {
      let cardURL = `${testRealm}pine.json`;
      let cardJSON = JSON.stringify({
        data: {
          type: 'card',
          meta: { adoptsFrom: { module: `${testRealm}pine`, name: 'Pine' } },
        },
      });
      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          return {
            card: {
              serialized: null,
              searchDoc: null,
              displayNames: null,
              deps: [`${testRealm}pine`],
              types: null,
              isolatedHTML: '<h1>pine</h1>',
              headHTML: null,
              atomHTML: null,
              embeddedHTML: null,
              fittedHTML: null,
              iconHTML: null,
              markdown: null,
            },
            fileRender: {
              isolatedHTML: '<pre>pine</pre>',
              headHTML: null,
              atomHTML: null,
              embeddedHTML: null,
              fittedHTML: null,
              iconHTML: null,
              markdown: null,
            },
            meta: {
              requestId: 'render-req-9',
              diagnostics: {
                launchMs: 5,
                renderElapsedMs: 100,
                renderFormatsMs: {
                  card: { isolated: 80 },
                  file: { isolated: 6 },
                },
              },
            },
          };
        },
        async prerenderModule() {
          throw new Error('not used by the prerender-html pass');
        },
        async runCommand() {
          throw new Error('not used by the prerender-html pass');
        },
      };
      await runPassAt({
        realmURL: new URL(testRealm),
        changes: [{ url: cardURL, operation: 'update' }],
        generation: 1,
        loaderEpoch: 'epoch-a',
        spawningJobId: null,
        ...noPreWarmDeps,
        indexWriter,
        virtualNetwork,
        reader: stubReader(new Map([[cardURL, cardJSON]])),
        prerenderer,
        auth: () => 'test-auth',
        jobInfo: jobInfo(),
      });

      // The visit's HTTP correlation id lands under `prerenderHtmlRequestId`
      // — never `requestId`, which always names an index visit — and one
      // visit produces both of a URL's rows, so the same blob lands on both.
      let expected = {
        launchMs: 5,
        renderElapsedMs: 100,
        renderFormatsMs: { card: { isolated: 80 }, file: { isolated: 6 } },
        prerenderHtmlRequestId: 'render-req-9',
      };
      let instanceRow = await productionRow(cardURL, 'instance');
      assert.deepEqual(
        withoutWriteSideStamps(
          instanceRow.diagnostics,
          'the instance row',
          assert,
        ),
        expected,
      );
      let fileRow = await productionRow(cardURL, 'file');
      assert.deepEqual(
        withoutWriteSideStamps(fileRow.diagnostics, 'the file row', assert),
        expected,
      );
      assert.strictEqual(
        instanceRow.diagnostics?.invalidationId,
        fileRow.diagnostics?.invalidationId,
        "both of the URL's rows are attributed to the pass that wrote them",
      );
    });

    test('the pass stamps every rendering with its own grouping id and write order', async function (assert) {
      // The render channel is its own fan-out: an operator asking "what did
      // this prerender_html job render, and in what order?" reads the two
      // stamps below off the rows, the same way they read an index pass's
      // fan-out. The grouping id is per batch, so it is the render channel's
      // own key and does not equal the spawning index pass's — the two
      // channels join on url.
      let urls = [
        `${testRealm}zzz.json`,
        `${testRealm}aaa.json`,
        `${testRealm}bbb.json`,
      ];
      let batch = await makeBatch(4);
      await batch.seedPrerenderedHtmlInvalidations(
        urls.map((url) => ({ url, operation: 'update' as const })),
      );
      for (let [i, url] of urls.entries()) {
        await batch.updatePrerenderedHtmlEntry(new URL(url), {
          type: 'instance',
          isolatedHtml: `<h1>${i}</h1>`,
          deps: [],
          // Only the middle rendering reports any diagnostics of its own, so
          // this also pins that a rendering with none is still attributable.
          ...(i === 1 ? { diagnostics: { renderElapsedMs: 7 } } : {}),
        });
      }
      await batch.done();

      let rows = (await adapter.execute(
        `SELECT url, diagnostics FROM prerendered_html
          WHERE realm_url = $1 AND type = 'instance'
          ORDER BY (diagnostics->>'writeSeq')::int`,
        { bind: [testRealm] },
      )) as { url: string; diagnostics: Record<string, unknown> | null }[];

      assert.deepEqual(
        rows.map((row) => row.url),
        urls,
        'writeSeq orders the renderings the way the pass wrote them, not lexically',
      );
      assert.deepEqual(
        rows.map((row) => row.diagnostics?.writeSeq),
        [0, 1, 2],
        'the sequence is 0-based and gapless across the pass',
      );
      assert.strictEqual(
        new Set(rows.map((row) => row.diagnostics?.invalidationId)).size,
        1,
        'one grouping id covers the whole pass',
      );
      assert.strictEqual(
        rows[1]?.diagnostics?.renderElapsedMs,
        7,
        "the stamps merge around a rendering's own diagnostics rather than replacing them",
      );
    });

    test('the index channel stamps each write with its position, and a rewrite keeps the first', async function (assert) {
      // The visit loop hands its rows to a write-behind buffer that drains
      // them in one multi-row upsert, so a row's position has to be taken
      // where it entered the buffer: `indexedAt` alone cannot separate rows
      // one drain wrote, and the drain itself collapses two writes of the
      // same row into one. A row written again keeps the position its first
      // write took — on either side of a flush, since a rewrite can land on
      // either side of one — while its contents are the last write's. The
      // positions stay gapless: the rewrites below consume none of their own.
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      let file = (lastModified: number) => ({
        type: 'file' as const,
        lastModified,
        resourceCreatedAt: lastModified,
        deps: new Set<string>(),
      });
      let url = (path: string) => new URL(`${testRealm}${path}`);
      await batch.invalidate([url('zzz.gts'), url('aaa.gts'), url('bbb.gts')]);
      await batch.bufferEntry(url('zzz.gts'), file(1));
      await batch.bufferEntry(url('aaa.gts'), file(2));
      // Rewritten before the buffer drains — the same visit, correcting the
      // row it already wrote.
      await batch.bufferEntry(url('zzz.gts'), file(3));
      await batch.flushWriteBuffer();
      // Rewritten again after the drain, so the position has to outlive the
      // buffer that carried it.
      await batch.bufferEntry(url('zzz.gts'), file(4));
      await batch.bufferEntry(url('bbb.gts'), file(5));
      await batch.done();

      let rows = (await adapter.execute(
        `SELECT url, last_modified,
                diagnostics->>'writeSeq' AS seq,
                diagnostics->>'invalidationId' AS invalidation_id
           FROM boxel_index
          WHERE realm_url = $1 AND type = 'file'
          ORDER BY (diagnostics->>'writeSeq')::int`,
        { bind: [testRealm] },
      )) as {
        url: string;
        last_modified: string | number | null;
        seq: string | null;
        invalidation_id: string | null;
      }[];

      assert.deepEqual(
        rows.map((row) => row.url),
        [url('zzz.gts').href, url('aaa.gts').href, url('bbb.gts').href],
        'writeSeq replays the order the pass wrote its rows, not the lexical order',
      );
      assert.deepEqual(
        rows.map((row) => row.seq),
        ['0', '1', '2'],
        'the rewrites kept zzz.gts at position 0 and consumed no position of their own',
      );
      assert.strictEqual(
        Number(rows[0]?.last_modified),
        4,
        "the row's contents are the last write's, even though its position is the first write's",
      );
      assert.strictEqual(
        new Set(rows.map((row) => row.invalidation_id)).size,
        1,
        'one grouping id covers the whole pass',
      );
    });

    test('the write buffer drains once the rows it holds reach its size budget, before the row-count threshold', async function (assert) {
      // A row is as large as what it carries, and a large text file's row
      // carries the file's whole text. The buffer drains on the size of what
      // it holds as well as on its row count, so a run of such rows is written
      // as it goes instead of piling up in the worker until the pass ends.
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      let text = 'x'.repeat(5 * 1024 * 1024);
      let file = (name: string) => ({
        type: 'file' as const,
        lastModified: 1,
        resourceCreatedAt: 1,
        deps: new Set<string>(),
        searchData: { name, content: text },
      });
      let pendingCount = async () =>
        Number(
          (
            (await adapter.execute(
              `SELECT COUNT(*) AS count FROM boxel_index_pending WHERE realm_url = $1`,
              { bind: [testRealm] },
            )) as { count: string | number }[]
          )[0]?.count,
        );

      await batch.bufferEntry(new URL(`${testRealm}a.txt`), file('a.txt'));
      assert.strictEqual(
        await pendingCount(),
        0,
        'a row under the size budget stays buffered',
      );

      await batch.bufferEntry(new URL(`${testRealm}b.txt`), file('b.txt'));
      assert.strictEqual(
        await pendingCount(),
        2,
        'the row that takes the buffer past its size budget drains both buffered rows, far short of the row-count threshold',
      );
    });

    test('a flush upserts error rows in slices bounded by their size once they take on their last-known-good rows', async function (assert) {
      // An error row is small in the buffer, but preparing it folds in the
      // row's last-known-good production version, which for a large text file
      // carries the file's whole text. Each upsert the flush sends is bounded
      // by the prepared rows' size, so error rows over large files are not
      // sent as one statement.
      let text = 'x'.repeat(9 * 1024 * 1024);
      let urls = [new URL(`${testRealm}a.txt`), new URL(`${testRealm}b.txt`)];
      let published = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await published.invalidate(urls);
      for (let url of urls) {
        await published.bufferEntry(url, {
          type: 'file',
          lastModified: 1,
          resourceCreatedAt: 1,
          deps: new Set<string>(),
          searchData: { content: text },
        });
      }
      await published.done();

      let failing = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      for (let url of urls) {
        await failing.bufferEntry(url, {
          type: 'file-error',
          error: {
            message: 'render failed',
            status: 500,
            additionalErrors: null,
          },
        });
      }

      let upserts = 0;
      let execute = adapter.execute.bind(adapter);
      adapter.execute = (async (sql: string, opts?: unknown) => {
        if (/^INSERT INTO boxel_index_pending\b/.test(sql)) {
          upserts++;
        }
        return await execute(sql, opts as any);
      }) as typeof adapter.execute;
      try {
        await failing.flushWriteBuffer();
      } finally {
        adapter.execute = execute;
      }

      assert.strictEqual(
        upserts,
        2,
        'each error row, prepared to the size of its last-known-good row, is upserted on its own',
      );
      let rows = (await adapter.execute(
        `SELECT url, has_error, octet_length(search_doc::text) AS search_doc_bytes
           FROM boxel_index_pending WHERE realm_url = $1 AND has_error
          ORDER BY url`,
        { bind: [testRealm] },
      )) as { url: string; has_error: boolean; search_doc_bytes: number }[];
      assert.deepEqual(
        rows.map((row) => [row.url, row.has_error]),
        urls.map((url) => [url.href, true]),
        'both error rows landed',
      );
      assert.true(
        rows.every((row) => Number(row.search_doc_bytes) > text.length),
        'each error row carries its last-known-good search doc',
      );
    });

    test('a retry resumes rows the prior attempt rendered instead of tombstoning them', async function (assert) {
      let url = `${testRealm}1.json`;
      let info = jobInfo();
      let attempt1 = await makeBatch(3, info);
      await attempt1.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      await attempt1.updatePrerenderedHtmlEntry(new URL(url), {
        type: 'instance',
        isolatedHtml: '<h1>attempt 1</h1>',
        deps: [],
      });
      // No done() — the attempt dies before its swap.

      let attempt2 = await makeBatch(3, { ...info, reservationId: 2 });
      assert.true(
        attempt2.resumedRows.has(url),
        'the retry resumes the prior attempt’s rendered row',
      );
      await attempt2.seedPrerenderedHtmlInvalidations([
        { url, operation: 'update' },
      ]);
      let pendingRows = (await adapter.execute(
        `SELECT is_deleted, isolated_html FROM prerendered_html_pending WHERE url = $1`,
        { bind: [url] },
      )) as { is_deleted: boolean | null; isolated_html: string | null }[];
      assert.strictEqual(
        pendingRows[0].isolated_html,
        '<h1>attempt 1</h1>',
        'seeding does not tombstone over the resumed row',
      );
      assert.false(Boolean(pendingRows[0].is_deleted));
      await attempt2.done();

      let row = await productionRow(url);
      assert.strictEqual(
        row.isolated_html,
        '<h1>attempt 1</h1>',
        'the resumed row is promoted by the retry’s swap',
      );
    });

    test('loaderEpoch: instance-only invalidations carry the stored epoch; executable invalidations mint a fresh one', async function (assert) {
      // Brand-new realm: no pass has committed an epoch yet.
      let instanceBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await instanceBatch.invalidate([new URL(`${testRealm}1.json`)]);
      assert.strictEqual(
        instanceBatch.loaderEpoch,
        '0',
        'an instance-only pass carries the no-epoch-yet sentinel',
      );
      await instanceBatch.done();

      let moduleBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await moduleBatch.invalidate([new URL(`${testRealm}some-module.gts`)]);
      let minted = moduleBatch.loaderEpoch;
      assert.notStrictEqual(
        minted,
        '0',
        'an executable invalidation mints a fresh epoch',
      );
      assert.strictEqual(
        moduleBatch.loaderEpoch,
        minted,
        'the minted epoch is stable across reads within the batch',
      );
      await moduleBatch.done();

      let followupBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await followupBatch.invalidate([new URL(`${testRealm}2.json`)]);
      assert.strictEqual(
        followupBatch.loaderEpoch,
        minted,
        'a later instance-only pass carries the committed epoch forward',
      );
      await followupBatch.done();

      let laterModuleBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await laterModuleBatch.invalidate([new URL(`${testRealm}other.gts`)]);
      assert.notStrictEqual(
        laterModuleBatch.loaderEpoch,
        minted,
        'the next module change mints a different epoch',
      );
    });

    test('loaderEpoch: noted URLs feed the executable scan without joining the invalidation set', async function (assert) {
      // The from-scratch pass determines its URL list outside invalidate();
      // noting the list must fix the epoch before any visit or enqueue.
      let batch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      batch.noteInvalidatedURLs([
        `${testRealm}1.json`,
        `${testRealm}some-module.gts`,
      ]);
      assert.notStrictEqual(
        batch.loaderEpoch,
        '0',
        'noting an executable URL mints a fresh epoch',
      );
      assert.deepEqual(
        batch.invalidations,
        [],
        'noted URLs do not join the invalidation set',
      );
    });

    test('loaderEpoch: an uncommitted mint never becomes the stored epoch', async function (assert) {
      let moduleBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await moduleBatch.invalidate([new URL(`${testRealm}some-module.gts`)]);
      assert.notStrictEqual(moduleBatch.loaderEpoch, '0');
      // No done() — the pass dies before its swap.

      let nextBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await nextBatch.invalidate([new URL(`${testRealm}1.json`)]);
      assert.strictEqual(
        nextBatch.loaderEpoch,
        '0',
        'the stored epoch only moves when the minting pass commits',
      );
    });

    test('mode guards: channel-specific methods refuse the wrong batch kind', async function (assert) {
      let prerenderBatch = await makeBatch(1);
      await assert.rejects(
        prerenderBatch.updateEntry(new URL(`${testRealm}1.json`), {
          type: 'instance',
        } as Parameters<typeof prerenderBatch.updateEntry>[1]),
        /writes only the prerendered_html channel/,
      );
      await assert.rejects(
        prerenderBatch.invalidate([new URL(`${testRealm}1.json`)]),
        /does not compute invalidations/,
      );

      let indexBatch = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
      );
      await assert.rejects(
        indexBatch.seedPrerenderedHtmlInvalidations([
          { url: `${testRealm}1.json`, operation: 'update' },
        ]),
        /only valid on a prerenderHtmlOnly batch/,
      );
      await assert.rejects(
        indexBatch.updatePrerenderedHtmlEntry(new URL(`${testRealm}1.json`), {
          type: 'instance',
          deps: [],
        }),
        /only valid on a prerenderHtmlOnly batch/,
      );

      let unadopted = await indexWriter.createBatch(
        new URL(testRealm),
        virtualNetwork,
        jobInfo(),
        { prerenderHtmlOnly: true },
      );
      await assert.rejects(
        unadopted.updatePrerenderedHtmlEntry(new URL(`${testRealm}1.json`), {
          type: 'instance',
          deps: [],
        }),
        /before adopting the index generations it stamps/,
        'a prerender-html batch cannot stamp a row before it has read the index generations',
      );
      await assert.rejects(
        indexBatch.adoptIndexGenerations([`${testRealm}1.json`]),
        /only valid on a prerenderHtmlOnly batch/,
      );
    });

    // The job is enqueued mid-pass, before its spawning index pass commits,
    // and that pass takes its generation only when it commits. So the job
    // waits on the pass by job id, answered by the commit ledger, and stamps
    // each row from the index row it renders once the wait is over.
    module('spawning-pass gate', function () {
      const cardURL = `${testRealm}gated.json`;
      const cardSource = JSON.stringify({
        data: {
          type: 'card',
          meta: { adoptsFrom: { module: `${testRealm}pine`, name: 'Pine' } },
        },
      });

      function visitRecordingPrerenderer(visited: string[]): Prerenderer {
        return {
          async prerenderVisit(args: { url: string }) {
            visited.push(args.url);
            let rendering = {
              isolatedHTML: '<h1>rendered</h1>',
              headHTML: null,
              atomHTML: null,
              embeddedHTML: null,
              fittedHTML: null,
              iconHTML: null,
              markdown: null,
            };
            return {
              card: {
                serialized: null,
                searchDoc: null,
                displayNames: null,
                deps: [],
                types: null,
                ...rendering,
              },
              fileRender: rendering,
            };
          },
          async prerenderModule() {
            throw new Error('not used by the prerender-html pass');
          },
          async runCommand() {
            throw new Error('not used by the prerender-html pass');
          },
        } as unknown as Prerenderer;
      }

      async function insertIndexJob(): Promise<number> {
        let [row] = (await adapter.execute(
          `INSERT INTO jobs (job_type, concurrency_group, args, status, timeout)
           VALUES ('incremental-index', $1, '{}'::jsonb, 'unfulfilled', 600)
           RETURNING id`,
          { bind: [`indexing:${testRealm}`] },
        )) as { id: number | string }[];
        return Number(row.id);
      }

      async function indexRowAt(url: string, generation: number) {
        await adapter.execute(
          `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation)
           VALUES ($1, $1, $2, 'instance', $3)
           ON CONFLICT ON CONSTRAINT boxel_index_pkey DO UPDATE SET generation = EXCLUDED.generation`,
          { bind: [url, testRealm, generation] },
        );
      }

      // What an index pass's commit publishes, as far as the job can see it:
      // its rows, the realm's generation, and its ledger row.
      async function commitIndexPass(opts: {
        jobId: number;
        passId?: string;
        generation: number;
        urls: string[];
      }) {
        for (let url of opts.urls) {
          await indexRowAt(url, opts.generation);
        }
        await setRealmGeneration(opts.generation);
        await adapter.execute(
          `INSERT INTO realm_index_commits
             (realm_url, generation, base_generation, pass_id, job_id, urls, full_realm, committed_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, false, $7)`,
          {
            bind: [
              testRealm,
              opts.generation,
              opts.generation - 1,
              opts.passId ?? `pass-${opts.jobId}`,
              opts.jobId,
              JSON.stringify(opts.urls),
              Date.now(),
            ],
          },
        );
      }

      // A worker's claim on a job: live, or with a lease that has run out.
      async function reserve(
        jobId: number,
        lease: 'live' | 'expired' = 'live',
      ): Promise<number> {
        let [row] = (await adapter.execute(
          `INSERT INTO job_reservations (job_id, worker_id, locked_until)
           VALUES ($1, 'index-worker', NOW() + $2::interval) RETURNING id`,
          { bind: [jobId, lease === 'live' ? '1 hour' : '-1 minute'] },
        )) as { id: number | string }[];
        return Number(row.id);
      }

      // How the worker manager records a worker that died: the reservation is
      // closed, with its lease still in the future.
      async function closeReservation(id: number) {
        await adapter.execute(
          `UPDATE job_reservations SET completed_at = NOW() WHERE id = $1`,
          { bind: [id] },
        );
      }

      function passArgs(opts: {
        spawningIndexPasses: SpawningIndexPass[];
        visited: string[];
      }): Parameters<typeof runPrerenderHtmlPass>[0] {
        return {
          realmURL: new URL(testRealm),
          changes: [{ url: cardURL, operation: 'update' }],
          spawningIndexPasses: opts.spawningIndexPasses,
          generation: 0,
          loaderEpoch: 'epoch-a',
          spawningJobId: opts.spawningIndexPasses[0]?.jobId ?? null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader: stubReader(new Map([[cardURL, cardSource]])),
          prerenderer: visitRecordingPrerenderer(opts.visited),
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
          dbAdapter: adapter,
        };
      }

      test('each visit renders with the sessions current when it starts', async function (assert) {
        let otherURL = `${testRealm}other-card.json`;
        let args = passArgs({ spawningIndexPasses: [], visited: [] });
        let asked = 0;
        let used: string[] = [];
        await runPrerenderHtmlPass({
          ...args,
          changes: [
            ...args.changes,
            { url: otherURL, operation: 'update' as const },
          ],
          reader: stubReader(
            new Map([
              [cardURL, cardSource],
              [otherURL, cardSource],
            ]),
          ),
          auth: () => `sessions-${++asked}`,
          prerenderer: {
            ...args.prerenderer,
            async prerenderVisit(visit) {
              used.push(visit.auth);
              return await args.prerenderer.prerenderVisit(visit);
            },
          },
        });
        assert.deepEqual(used, ['sessions-1', 'sessions-2']);
      });

      test("a peer's commit does not release the visits; the spawning pass's commit does", async function (assert) {
        await commitIndexPass({
          jobId: await insertIndexJob(),
          generation: 1,
          urls: [cardURL],
        });
        let spawner = await insertIndexJob();
        let peer = await insertIndexJob();

        let visited: string[] = [];
        let pass = runPrerenderHtmlPass(
          passArgs({ spawningIndexPasses: passes(spawner), visited }),
        );

        // The peer overtakes the spawner and commits first, taking the
        // generation the spawner anticipated when it set up. The realm's
        // generation now reads past anything the spawner could have been
        // told at enqueue time.
        await commitIndexPass({
          jobId: peer,
          generation: 2,
          urls: [`${testRealm}elsewhere.json`],
        });
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.deepEqual(
          visited,
          [],
          'the visits are still held after a peer pass committed',
        );

        await commitIndexPass({
          jobId: spawner,
          generation: 3,
          urls: [cardURL],
        });
        let result = await pass;

        assert.deepEqual(
          visited,
          [cardURL],
          'the spawning pass’s commit released the visits',
        );
        assert.ok(
          (result.spawnGateMs ?? 0) >= 1000,
          `the wait is reported on the result (${result.spawnGateMs} ms)`,
        );
        assert.strictEqual(
          result.generation,
          3,
          'the pass reports the committed generation it rendered against',
        );
        let row = await productionRow(cardURL);
        assert.strictEqual(
          row.generation,
          3,
          'the row is stamped with the generation the spawning pass committed',
        );
        assert.strictEqual(row.diagnostics?.stampedFromIndexGeneration, 3);
      });

      test("an earlier attempt of the same job committing does not release a wait on the rerun's pass", async function (assert) {
        // A job whose reservation expired runs again under the same id. The
        // first attempt's commit is on the ledger under that id, but the
        // rerun's pass — the one this job's changes came from — is not.
        await commitIndexPass({
          jobId: await insertIndexJob(),
          generation: 1,
          urls: [cardURL],
        });
        let spawner = await insertIndexJob();
        await commitIndexPass({
          jobId: spawner,
          passId: 'first-attempt',
          generation: 2,
          urls: [cardURL],
        });

        let visited: string[] = [];
        let pass = runPrerenderHtmlPass(
          passArgs({
            spawningIndexPasses: [
              { jobId: spawner, passId: 'second-attempt', reservationId: null },
            ],
            visited,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.deepEqual(
          visited,
          [],
          'the visits are still held while the rerun has not committed',
        );

        await commitIndexPass({
          jobId: spawner,
          passId: 'second-attempt',
          generation: 3,
          urls: [cardURL],
        });
        await pass;
        assert.deepEqual(
          visited,
          [cardURL],
          'the rerun’s commit released them',
        );
        let row = await productionRow(cardURL);
        assert.strictEqual(
          row.generation,
          3,
          'the row is stamped with the rerun’s generation',
        );
      });

      test('a spawning pass that stops running without committing releases the visits', async function (assert) {
        await commitIndexPass({
          jobId: await insertIndexJob(),
          generation: 4,
          urls: [cardURL],
        });
        let spawner = await insertIndexJob();

        let visited: string[] = [];
        let pass = runPrerenderHtmlPass(
          passArgs({ spawningIndexPasses: passes(spawner), visited }),
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.deepEqual(visited, [], 'the visits wait while it runs');

        await adapter.execute(
          `UPDATE jobs SET status = 'rejected' WHERE id = $1`,
          { bind: [spawner] },
        );
        let result = await pass;

        assert.deepEqual(
          visited,
          [cardURL],
          'the visits render against the committed index once it has stopped',
        );
        let row = await productionRow(cardURL);
        assert.strictEqual(
          row.generation,
          4,
          'the row takes the generation of the index row production still holds',
        );
        assert.strictEqual(result.generation, 4);
      });

      test('a job whose only pass was replaced by a retry renders nothing', async function (assert) {
        await commitIndexPass({
          jobId: await insertIndexJob(),
          generation: 1,
          urls: [cardURL],
        });
        let spawner = await insertIndexJob();
        let firstAttempt = await reserve(spawner);

        let visited: string[] = [];
        let pass = runPrerenderHtmlPass(
          passArgs({
            spawningIndexPasses: [
              {
                jobId: spawner,
                passId: 'first-attempt',
                reservationId: firstAttempt,
              },
            ],
            visited,
          }),
        );
        await closeReservation(firstAttempt);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.deepEqual(visited, [], 'it waits while no retry has started');

        await reserve(spawner);
        let result = await pass;
        assert.deepEqual(visited, [], 'the retry queues the render instead');
        assert.deepEqual(result.invalidations, []);
        assert.strictEqual(
          await productionRow(cardURL),
          undefined,
          'and nothing was published, not even a tombstone',
        );
      });

      test('a job with a replaced pass still renders for its other pass', async function (assert) {
        let retried = await insertIndexJob();
        let firstAttempt = await reserve(retried);
        await closeReservation(firstAttempt);
        await reserve(retried);
        let spawner = await insertIndexJob();
        await reserve(spawner);

        let visited: string[] = [];
        let pass = runPrerenderHtmlPass(
          passArgs({
            spawningIndexPasses: [
              {
                jobId: retried,
                passId: 'first-attempt',
                reservationId: firstAttempt,
              },
              ...passes(spawner),
            ],
            visited,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.deepEqual(visited, [], 'it waits for the other pass');
        await commitIndexPass({
          jobId: spawner,
          generation: 1,
          urls: [cardURL],
        });
        await pass;
        assert.deepEqual(visited, [cardURL]);
      });

      test('a failed read of the spawning pass does not fail the job', async function (assert) {
        let spawner = await insertIndexJob();
        await reserve(spawner);
        let failures = 0;
        let flaky = new Proxy(adapter, {
          get(target, property) {
            if (property === 'execute') {
              return async (...args: Parameters<PgAdapter['execute']>) => {
                if (args[0].includes('realm_index_commits') && failures < 2) {
                  failures++;
                  throw new Error('connection terminated');
                }
                return await target.execute(...args);
              };
            }
            let value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });

        let visited: string[] = [];
        let pass = runPrerenderHtmlPass({
          ...passArgs({ spawningIndexPasses: passes(spawner), visited }),
          dbAdapter: flaky,
        });
        await commitIndexPass({
          jobId: spawner,
          generation: 1,
          urls: [cardURL],
        });
        await pass;
        assert.strictEqual(failures, 2, 'two reads failed');
        assert.deepEqual(visited, [cardURL], 'and the job rendered');
      });

      // How long the gate waits with no worker holding the spawning job is ten
      // minutes, so these move the clock past it mid-wait.
      module('past ten minutes of waiting', function (hooks) {
        let clock: sinon.SinonFakeTimers | undefined;

        hooks.afterEach(function () {
          clock?.restore();
          clock = undefined;
        });

        async function passElevenMinutes() {
          await new Promise((resolve) => setTimeout(resolve, 500));
          let now = Date.now() + 11 * 60_000;
          clock?.restore();
          clock = sinon.useFakeTimers({ toFake: ['Date'], now });
          // Longer than the gap between two polls.
          await new Promise((resolve) => setTimeout(resolve, 2500));
        }

        test('a spawning pass a worker is still running holds the visits until it commits', async function (assert) {
          await commitIndexPass({
            jobId: await insertIndexJob(),
            generation: 1,
            urls: [cardURL],
          });
          let spawner = await insertIndexJob();
          await reserve(spawner);
          // A second pass the job waits on, back in the queue.
          let queued = await insertIndexJob();

          let visited: string[] = [];
          let pass = runPrerenderHtmlPass(
            passArgs({ spawningIndexPasses: passes(spawner, queued), visited }),
          );
          await passElevenMinutes();
          assert.deepEqual(visited, [], 'the visits are still held');

          await commitIndexPass({
            jobId: spawner,
            generation: 2,
            urls: [cardURL],
          });
          await commitIndexPass({
            jobId: queued,
            generation: 3,
            urls: [cardURL],
          });
          await pass;
          assert.deepEqual(visited, [cardURL], 'the commits released them');
          let row = await productionRow(cardURL);
          assert.strictEqual(
            row.generation,
            3,
            'the row matches the generation the passes committed, so nothing has to render it again',
          );
        });

        test('a spawning job no worker holds releases the visits', async function (assert) {
          await commitIndexPass({
            jobId: await insertIndexJob(),
            generation: 1,
            urls: [cardURL],
          });
          let spawner = await insertIndexJob();
          // The worker that ran it died: its reservation is open but expired.
          await reserve(spawner, 'expired');

          let visited: string[] = [];
          let pass = runPrerenderHtmlPass(
            passArgs({ spawningIndexPasses: passes(spawner), visited }),
          );
          await new Promise((resolve) => setTimeout(resolve, 500));
          assert.deepEqual(visited, [], 'the visits wait at first');
          await passElevenMinutes();
          await pass;
          assert.deepEqual(
            visited,
            [cardURL],
            'the job gives its worker back rather than wait for one to claim the spawner',
          );
        });

        test('a spawning job that loses its worker mid-wait has ten minutes from then to be claimed', async function (assert) {
          let spawner = await insertIndexJob();
          let reservation = await reserve(spawner);

          let visited: string[] = [];
          let pass = runPrerenderHtmlPass(
            passArgs({ spawningIndexPasses: passes(spawner), visited }),
          );
          await passElevenMinutes();
          await closeReservation(reservation);
          await new Promise((resolve) => setTimeout(resolve, 2500));
          assert.deepEqual(
            visited,
            [],
            'the time a worker held it does not count',
          );
          await passElevenMinutes();
          await pass;
          assert.deepEqual(visited, [cardURL], 'the visits are released');
        });
      });

      test("each row takes its own index row's generation, and the realm's only where it has none", async function (assert) {
        // The card's instance row was last committed at 2; peer passes have
        // since carried the realm to 5 without touching it. The file row has
        // no index row at all here.
        await indexRowAt(cardURL, 2);
        await setRealmGeneration(5);

        let visited: string[] = [];
        let result = await runPrerenderHtmlPass(
          passArgs({ spawningIndexPasses: [], visited }),
        );

        let instanceRow = await productionRow(cardURL, 'instance');
        assert.strictEqual(
          instanceRow.generation,
          2,
          'the instance row matches the index row it renders, so it reads as current rather than ahead of it',
        );
        assert.strictEqual(
          instanceRow.diagnostics?.stampedFromIndexGeneration,
          2,
          'and records the index generation it was read from',
        );
        let fileRow = await productionRow(cardURL, 'file');
        assert.strictEqual(
          fileRow.generation,
          5,
          'a row with no index row takes the realm’s committed generation',
        );
        assert.strictEqual(
          fileRow.diagnostics?.stampedFromIndexGeneration,
          undefined,
          'and records no index generation',
        );
        assert.strictEqual(result.generation, 5);
      });

      // The queue lets go of a job that something else finished, or that went
      // quiet for its whole deadline, and runs its next job beside the handler
      // it stopped waiting for. These pin how soon that handler stops.
      module('a pass the queue released', function (hooks) {
        const releasedReservation = 9101;

        function releasedJobInfo() {
          return { ...jobInfo(), reservationId: releasedReservation };
        }

        hooks.afterEach(function () {
          forgetReleasedJob(releasedReservation);
        });

        test('stops waiting on its spawning pass and renders nothing', async function (assert) {
          let spawner = await insertIndexJob();
          let visited: string[] = [];
          let pass = runPrerenderHtmlPass({
            ...passArgs({ spawningIndexPasses: passes(spawner), visited }),
            jobInfo: releasedJobInfo(),
          });
          await new Promise((resolve) => setTimeout(resolve, 500));
          assert.deepEqual(visited, [], 'the visits are held on the pass');

          releaseJob(releasedReservation);
          await assert.rejects(
            pass,
            (e: unknown) => e instanceof JobReleasedError,
            'the pass ends as soon as the queue releases it, not when its spawning pass commits',
          );
          assert.deepEqual(visited, [], 'nothing was rendered');
          assert.strictEqual(
            await productionRow(cardURL),
            undefined,
            'and nothing was published',
          );
        });

        test('stops after the file it is on', async function (assert) {
          await commitIndexPass({
            jobId: await insertIndexJob(),
            generation: 1,
            urls: [cardURL],
          });
          let urls = [
            cardURL,
            `${testRealm}gated-2.json`,
            `${testRealm}gated-3.json`,
          ];
          let visited: string[] = [];
          let recording = visitRecordingPrerenderer(visited);
          let prerenderer: Prerenderer = {
            ...recording,
            async prerenderVisit(args) {
              let result = await recording.prerenderVisit(args);
              // The queue lets go while the first file is rendering.
              releaseJob(releasedReservation);
              return result;
            },
          };
          await assert.rejects(
            runPrerenderHtmlPass({
              ...passArgs({ spawningIndexPasses: [], visited }),
              changes: urls.map((url) => ({
                url,
                operation: 'update' as const,
              })),
              generation: 1,
              spawningJobId: null,
              reader: stubReader(new Map(urls.map((url) => [url, cardSource]))),
              prerenderer,
              jobInfo: releasedJobInfo(),
            }),
            (e: unknown) => e instanceof JobReleasedError,
          );
          assert.deepEqual(
            visited,
            [cardURL],
            'the pass finished the file it was on and rendered no other',
          );
          for (let url of urls) {
            assert.strictEqual(
              await productionRow(url),
              undefined,
              `${url} was not published`,
            );
          }
        });
      });
    });

    module('per-URL failure isolation', function () {
      function renderedVisitResponse(tag: string) {
        return {
          card: {
            serialized: null,
            searchDoc: null,
            displayNames: null,
            deps: [],
            types: null,
            isolatedHTML: `<h1>${tag}</h1>`,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            iconHTML: null,
            markdown: null,
          },
          fileRender: {
            isolatedHTML: `<pre>${tag}</pre>`,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            iconHTML: null,
            markdown: null,
          },
        };
      }

      // A transport-level failure — the visit's prerender request rejecting
      // before any response document exists — can only be simulated at the
      // Prerenderer seam; the in-band error paths all require a response.
      function abortingPrerenderer(failUrlSubstring: string): Prerenderer {
        return {
          async prerenderVisit(args) {
            if (args.url.includes(failUrlSubstring)) {
              // As the prerender client throws it: marked a transient
              // request failure.
              throw markVisitRequestFailure(
                new Error(
                  'Prerender request to http://prerender-manager/prerender-visit aborted after 120000ms (requestId=test-abort)',
                ),
              );
            }
            return renderedVisitResponse('rendered');
          },
          async prerenderModule() {
            throw new Error('not used by the prerender-html pass');
          },
          async runCommand() {
            throw new Error('not used by the prerender-html pass');
          },
        };
      }

      function cardJSON() {
        return JSON.stringify({
          data: {
            type: 'card',
            meta: { adoptsFrom: { module: `${testRealm}pine`, name: 'Pine' } },
          },
        });
      }

      test('a failed visit request lands error rows at the batch generation and the rest of the batch still swaps', async function (assert) {
        let failedURL = `${testRealm}mango.json`;
        let healthyURL = `${testRealm}pine.json`;
        await writeInstance(1, failedURL, '<h1>good</h1>', {
          deps: [`${testRealm}dep.gts`],
        });

        let { stats } = await runPassAt({
          realmURL: new URL(testRealm),
          changes: [
            { url: failedURL, operation: 'update' },
            { url: healthyURL, operation: 'update' },
          ],
          generation: 2,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader: stubReader(
            new Map([
              [failedURL, cardJSON()],
              [healthyURL, cardJSON()],
            ]),
          ),
          prerenderer: abortingPrerenderer('mango'),
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
        });

        let instanceRow = await productionRow(failedURL);
        assert.strictEqual(
          instanceRow.generation,
          2,
          'the error row carries the batch generation, so the reconcile sweep reads the failure as this generation’s recorded outcome',
        );
        // A request failure is transient: with a good render to keep, it is
        // withheld rather than published as the card's render error.
        assert.strictEqual(
          instanceRow.error_doc,
          null,
          'the request failure is not the card’s current render error',
        );
        assert.ok(
          (
            instanceRow.diagnostics as Diagnostics | null
          )?.transientRenderError?.message?.includes('aborted after 120000ms'),
          'its diagnostics carry the underlying request failure',
        );
        assert.strictEqual(
          instanceRow.isolated_html,
          '<h1>good</h1>',
          'the last-known-good HTML is kept',
        );
        assert.false(Boolean(instanceRow.is_deleted));

        let fileRow = await productionRow(failedURL, 'file');
        assert.strictEqual(fileRow.generation, 2);
        assert.ok(
          fileRow.error_doc?.message?.includes('aborted after 120000ms'),
          'the file rendering records the same failure',
        );

        let healthyRow = await productionRow(healthyURL);
        assert.strictEqual(
          healthyRow.isolated_html,
          '<h1>rendered</h1>',
          'the failure does not discard the rest of the batch',
        );
        assert.strictEqual(healthyRow.error_doc, null);

        assert.strictEqual(stats.instanceErrors, 1);
        assert.strictEqual(stats.fileErrors, 1);
        assert.strictEqual(stats.instancesIndexed, 1);
        assert.strictEqual(stats.filesIndexed, 1);
      });

      test('a failed visit of a URL with no prior rendering still records which rows it owes', async function (assert) {
        let newCardURL = `${testRealm}brand-new.json`;
        let plainFileURL = `${testRealm}notes.txt`;

        let { stats } = await runPassAt({
          realmURL: new URL(testRealm),
          changes: [
            { url: newCardURL, operation: 'update' },
            { url: plainFileURL, operation: 'update' },
          ],
          generation: 1,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader: stubReader(
            new Map([
              [newCardURL, cardJSON()],
              [plainFileURL, 'plain text'],
            ]),
          ),
          // Every visit fails: there is no last-known-good rendering to
          // protect, so instance-ness comes from re-parsing the source.
          prerenderer: abortingPrerenderer(''),
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
        });

        let cardInstanceRow = await productionRow(newCardURL);
        assert.ok(
          cardInstanceRow.error_doc?.message?.includes('aborted after'),
          'a card resource surfaces its failure as an instance error even with no prior row to protect',
        );
        assert.strictEqual(cardInstanceRow.isolated_html, null);
        let cardFileRow = await productionRow(newCardURL, 'file');
        assert.ok(cardFileRow.error_doc?.message?.includes('aborted after'));

        let plainInstanceRow = await productionRow(plainFileURL);
        assert.strictEqual(
          plainInstanceRow,
          undefined,
          'a non-card file owes no instance rendering',
        );
        let plainFileRow = await productionRow(plainFileURL, 'file');
        assert.ok(plainFileRow.error_doc?.message?.includes('aborted after'));

        assert.strictEqual(stats.instanceErrors, 1);
        assert.strictEqual(stats.fileErrors, 2);
      });

      test('the tombstoned-live-types oracle protects a card whose source no longer parses as one', async function (assert) {
        let url = `${testRealm}mango.json`;
        await writeInstance(1, url, '<h1>good</h1>');

        // The source served at failure time is JSON but not a card resource,
        // so the re-parse fallback cannot classify the URL — the instance
        // error can only come from the batch's record of the live production
        // row types its tombstone seeding overwrote.
        let { stats } = await runPassAt({
          realmURL: new URL(testRealm),
          changes: [{ url, operation: 'update' }],
          generation: 2,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader: stubReader(new Map([[url, '{"hello":"world"}']])),
          prerenderer: abortingPrerenderer('mango'),
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
        });

        let instanceRow = await productionRow(url);
        assert.strictEqual(
          instanceRow.error_doc,
          null,
          'the request failure is withheld over the kept render',
        );
        assert.ok(
          (
            instanceRow.diagnostics as Diagnostics | null
          )?.transientRenderError?.message?.includes('aborted after'),
          'the previously-live instance row records the failure instead of staying tombstoned',
        );
        assert.false(Boolean(instanceRow.is_deleted));
        assert.strictEqual(
          instanceRow.isolated_html,
          '<h1>good</h1>',
          'the last-known-good HTML survives',
        );
        assert.strictEqual(stats.instanceErrors, 1);
        assert.strictEqual(stats.fileErrors, 1);
      });

      test('consecutive visit-request failures extend the recorded run; a successful render clears it', async function (assert) {
        let url = `${testRealm}mango.json`;
        let passArgs = (
          generation: number,
          prerenderer: Prerenderer,
        ): PassAtArgs => ({
          realmURL: new URL(testRealm),
          changes: [{ url, operation: 'update' }],
          generation,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader: stubReader(new Map([[url, cardJSON()]])),
          prerenderer,
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
        });

        await runPassAt(passArgs(1, abortingPrerenderer('mango')));
        let row = await productionRow(url);
        assert.true(Boolean(row.error_doc?.visitRequestFailure));
        assert.strictEqual(
          row.error_doc?.consecutiveVisitFailures,
          1,
          'the first failure starts a run of one',
        );

        await runPassAt(passArgs(2, abortingPrerenderer('mango')));
        row = await productionRow(url);
        assert.strictEqual(
          row.error_doc?.consecutiveVisitFailures,
          2,
          'a repeat failure extends the run',
        );

        let succeeding: Prerenderer = {
          ...abortingPrerenderer('never-matches'),
          async prerenderVisit() {
            return renderedVisitResponse('recovered');
          },
        };
        await runPassAt(passArgs(3, succeeding));
        row = await productionRow(url);
        assert.strictEqual(
          row.error_doc,
          null,
          'a successful render replaces the row and ends the run',
        );
        assert.strictEqual(row.isolated_html, '<h1>recovered</h1>');
      });

      test('a retry re-visits URLs whose prior attempt recorded a render failure', async function (assert) {
        let url = `${testRealm}1.json`;
        let info = jobInfo();
        let attempt1 = await makeBatch(3, info);
        await attempt1.seedPrerenderedHtmlInvalidations([
          { url, operation: 'update' },
        ]);
        await attempt1.updatePrerenderedHtmlEntry(new URL(url), {
          type: 'instance-error',
          error: { message: 'boom', status: 500, additionalErrors: null },
        });
        // No done() — the attempt dies before its swap.

        let attempt2 = await makeBatch(3, { ...info, reservationId: 2 });
        assert.false(
          attempt2.resumedRows.has(url),
          'an error row is not resumed — the retry gives the URL a second chance to render',
        );
      });
    });

    module('a file that reads as missing', function () {
      const notesURL = `${testRealm}notes.txt`;

      async function indexFileRow(url: string, isDeleted: boolean) {
        await adapter.execute(
          `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, is_deleted)
           VALUES ($1, $1, $2, 'file', 1, $3)`,
          { bind: [url, testRealm, isDeleted] },
        );
      }

      // Reads of `url` come back missing `misses` times before the file is
      // served, the way a realm-server instance with a stale view of the
      // directory answers until its view catches up.
      function readerMissing(url: string, misses: number) {
        let reads = 0;
        let reader: Reader = {
          async readFile(fileURL: URL) {
            if (fileURL.href !== url) {
              return undefined;
            }
            reads++;
            if (reads <= misses) {
              return undefined;
            }
            return { content: 'plain text', lastModified: 0, path: url };
          },
          async readStream() {
            return undefined;
          },
          async mtimes() {
            return {};
          },
        };
        return { reader, reads: () => reads };
      }

      const fileRenderingPrerenderer: Prerenderer = {
        async prerenderVisit() {
          return {
            fileRender: {
              isolatedHTML: '<pre>notes</pre>',
              headHTML: null,
              atomHTML: null,
              embeddedHTML: null,
              fittedHTML: null,
              iconHTML: null,
              markdown: null,
            },
          };
        },
        async prerenderModule() {
          throw new Error('not used by the prerender-html pass');
        },
        async runCommand() {
          throw new Error('not used by the prerender-html pass');
        },
      };

      function passArgs(reader: Reader, rereadDelaysMs: number[]): PassAtArgs {
        return {
          realmURL: new URL(testRealm),
          changes: [{ url: notesURL, operation: 'update' }],
          generation: 2,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader,
          prerenderer: fileRenderingPrerenderer,
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
          writtenFileRereadDelaysMs: rereadDelaysMs,
        };
      }

      // The record the realm keeps of a file it just created, which it
      // removes when it removes the file.
      async function realmCreatedFile(localPath: string) {
        await adapter.execute(
          `INSERT INTO realm_file_meta (realm_url, file_path, created_at) VALUES ($1, $2, $3)`,
          { bind: [testRealm, localPath, Math.floor(Date.now() / 1000)] },
        );
      }

      test('is re-read and rendered when the committed index holds it', async function (assert) {
        await indexFileRow(notesURL, false);
        await realmCreatedFile('notes.txt');
        // The visit reads the file under both of its URL forms before it
        // gives up, so two misses are one failed attempt.
        let { reader, reads } = readerMissing(notesURL, 2);

        await runPassAt(passArgs(reader, [5, 5, 5]));

        let row = await productionRow(notesURL, 'file');
        assert.strictEqual(
          row?.isolated_html,
          '<pre>notes</pre>',
          'the file the index pass read gets its HTML',
        );
        assert.false(Boolean(row?.is_deleted));
        assert.strictEqual(reads(), 3, 'the file was read again once');
      });

      test('is re-read and rendered when the index holds no row for it yet', async function (assert) {
        // The spawning pass had not committed by the time the visits began.
        await realmCreatedFile('notes.txt');
        let { reader, reads } = readerMissing(notesURL, 2);

        await runPassAt(passArgs(reader, [5, 5, 5]));

        let row = await productionRow(notesURL, 'file');
        assert.strictEqual(
          row?.isolated_html,
          '<pre>notes</pre>',
          'the file the realm just created gets its HTML',
        );
        assert.false(Boolean(row?.is_deleted));
        assert.strictEqual(reads(), 3, 'the file was read again once');
      });

      test('is taken as removed at once when the realm no longer records it', async function (assert) {
        // The index still holds the file, but the realm removed it after the
        // index pass committed.
        await indexFileRow(notesURL, false);
        let { reader, reads } = readerMissing(notesURL, Infinity);
        let start = Date.now();

        // Any re-read would hold the pass for a minute.
        await runPassAt(passArgs(reader, [60_000]));

        assert.true(
          Date.now() - start < 30_000,
          'the pass finishes without sleeping through a re-read delay',
        );
        assert.strictEqual(reads(), 2, 'one attempt, under both URL forms');
      });

      test('is taken as removed at once when the index holds it as a tombstone', async function (assert) {
        // A card delete that names the extensionless URL tombstones the
        // `.json` row while the fan-out still carries that form as an update.
        await indexFileRow(notesURL, true);
        // The realm records the file as just created, so the tombstone is the
        // only thing that can keep the pass from re-reading it.
        await realmCreatedFile('notes.txt');
        let { reader, reads } = readerMissing(notesURL, Infinity);
        let start = Date.now();

        // Any re-read would hold the pass for a minute.
        await runPassAt(passArgs(reader, [60_000]));

        assert.true(
          Date.now() - start < 30_000,
          'the pass finishes without sleeping through a re-read delay',
        );
        assert.strictEqual(reads(), 2, 'one attempt, under both URL forms');
        let row = await productionRow(notesURL, 'file');
        let live = Boolean(row) && !row?.is_deleted;
        assert.false(live, 'the file gets no live rendering');
      });
    });

    // The scope a render is keyed to decides which resident instances a
    // prerender tab may reuse. An index pass and the prerender_html job it
    // spawns render one view of the same realm from two queue jobs, so keying
    // on the job id alone would put them in different scopes and make each
    // drop what the other just built — while a *different* pass, whose whole
    // purpose is to observe a write, must not share one, and neither may a job
    // whose spawning pass another commit overlapped.
    module('render scope', function () {
      function scopeRecordingPrerenderer(scopes: (string | undefined)[]) {
        return {
          async prerenderVisit(args: { renderScope?: string }) {
            scopes.push(args.renderScope);
            return {
              card: {
                serialized: null,
                searchDoc: null,
                displayNames: null,
                deps: [],
                types: null,
                isolatedHTML: '<h1>rendered</h1>',
                headHTML: null,
                atomHTML: null,
                embeddedHTML: null,
                fittedHTML: null,
                iconHTML: null,
                markdown: null,
              },
              fileRender: {
                isolatedHTML: '<pre>rendered</pre>',
                headHTML: null,
                atomHTML: null,
                embeddedHTML: null,
                fittedHTML: null,
                iconHTML: null,
                markdown: null,
              },
            };
          },
          async prerenderModule() {
            throw new Error('not used by the prerender-html pass');
          },
          async runCommand() {
            throw new Error('not used by the prerender-html pass');
          },
        } as unknown as Prerenderer;
      }

      async function scopesForPass(opts: {
        spawningJobId: number | null;
        info: ReturnType<typeof jobInfo>;
        // The spawning pass's ledger row: the generation it read and the one
        // it committed. Absent, the job has no recorded spawning pass.
        spawner?: { baseGeneration: number; generation: number };
        // The realm's generation when the job adopts its stamps; defaults to
        // the spawning pass's commit.
        realmGeneration?: number;
      }): Promise<(string | undefined)[]> {
        let url = `${testRealm}scope-${opts.info.jobId}.json`;
        await writeInstance(1, url, '<h1>old</h1>');
        let scopes: (string | undefined)[] = [];
        let spawner = opts.spawner;
        let generation = opts.realmGeneration ?? spawner?.generation ?? 2;
        if (spawner && opts.spawningJobId !== null) {
          await adapter.execute(
            `INSERT INTO realm_index_commits
               (realm_url, generation, base_generation, pass_id, job_id, urls, full_realm, committed_at)
             VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, false, $6)`,
            {
              bind: [
                testRealm,
                spawner.generation,
                spawner.baseGeneration,
                `pass-${opts.spawningJobId}`,
                opts.spawningJobId,
                Date.now(),
              ],
            },
          );
        }
        await setRealmGeneration(generation);
        await runPrerenderHtmlPass({
          realmURL: new URL(testRealm),
          changes: [{ url, operation: 'update' }],
          spawningIndexPasses:
            spawner && opts.spawningJobId !== null
              ? passes(opts.spawningJobId)
              : [],
          generation,
          loaderEpoch: 'epoch-a',
          spawningJobId: opts.spawningJobId,
          ...noPreWarmDeps,
          // The ledger it checks its spawning pass against.
          dbAdapter: adapter,
          indexWriter,
          virtualNetwork,
          reader: stubReader(
            new Map([
              [
                url,
                JSON.stringify({
                  data: {
                    type: 'card',
                    meta: {
                      adoptsFrom: {
                        module: `${testRealm}pine`,
                        name: 'Pine',
                      },
                    },
                  },
                }),
              ],
            ]),
          ),
          prerenderer: scopeRecordingPrerenderer(scopes),
          auth: () => 'test-auth',
          jobInfo: opts.info,
        });
        return scopes;
      }

      test("the pass renders under its spawning index job's scope, not its own job id, when nothing else committed around it", async function (assert) {
        let spawning = jobInfo();
        let htmlJob = jobInfo();
        let scopes = await scopesForPass({
          spawningJobId: spawning.jobId,
          info: htmlJob,
          spawner: { baseGeneration: 1, generation: 2 },
        });

        assert.deepEqual(
          scopes,
          [renderScopeFor(testRealm, spawning.jobId)],
          'the visit carries the scope of the pass that computed the invalidation set',
        );
        assert.notOk(
          scopes.includes(renderScopeFor(testRealm, htmlJob.jobId)),
          'and not the scope of the queue job running it — a tab shared with the index visit would otherwise reload everything it just built',
        );
      });

      test('a pass whose spawning pass another commit overlapped renders under its own scope', async function (assert) {
        // Another writer's pass committed generation 2 while the spawning
        // pass ran, so the spawning pass committed 3 over state newer than
        // what its visits read and left resident.
        let spawning = jobInfo();
        let htmlJob = jobInfo();
        let scopes = await scopesForPass({
          spawningJobId: spawning.jobId,
          info: htmlJob,
          spawner: { baseGeneration: 1, generation: 3 },
        });

        assert.deepEqual(
          scopes,
          [renderScopeFor(testRealm, htmlJob.jobId)],
          "the visit reads afresh under the job's own scope",
        );
      });

      test('a pass that adopts a generation past its spawning pass renders under its own scope', async function (assert) {
        // The spawning pass committed 2 cleanly, but another writer's pass
        // committed 3 before this job adopted its stamps.
        let spawning = jobInfo();
        let htmlJob = jobInfo();
        let scopes = await scopesForPass({
          spawningJobId: spawning.jobId,
          info: htmlJob,
          spawner: { baseGeneration: 1, generation: 2 },
          realmGeneration: 3,
        });

        assert.deepEqual(
          scopes,
          [renderScopeFor(testRealm, htmlJob.jobId)],
          "the visit reads afresh under the job's own scope",
        );
      });

      test('a pass with a spawning job but no recorded spawning pass renders under its own scope', async function (assert) {
        // A job enqueued by a worker predating spawning passes carries its
        // spawning job but nothing the ledger can answer for, so there is no
        // telling whether its view moved.
        let spawning = jobInfo();
        let htmlJob = jobInfo();
        let scopes = await scopesForPass({
          spawningJobId: spawning.jobId,
          info: htmlJob,
        });

        assert.deepEqual(
          scopes,
          [renderScopeFor(testRealm, htmlJob.jobId)],
          "falls back to the job's own scope",
        );
      });

      test('a pass with no recorded spawning job falls back to its own', async function (assert) {
        // A job enqueued before `spawningJobId` existed, or by a path that
        // does not record one. Its own id still separates it from every
        // other pass, which is what correctness needs; only the sharing with
        // the index visit is lost.
        let htmlJob = jobInfo();
        let scopes = await scopesForPass({
          spawningJobId: null,
          info: htmlJob,
        });

        assert.deepEqual(
          scopes,
          [renderScopeFor(testRealm, htmlJob.jobId)],
          'falls back to the running job',
        );
      });

      test('a pass with no real queue job carries no scope at all', async function (assert) {
        // `tasks/prerender-html.ts` substitutes a `-1` placeholder jobInfo when
        // the queue supplies none, to keep the logging shape. Turning that into
        // `<realm>@-1` would be the one construction that puts genuinely
        // unrelated passes in one scope, so the placeholder carries no scope
        // and the page falls back to the job id — narrower, never unsound.
        let scopes = await scopesForPass({
          spawningJobId: null,
          info: {
            jobId: -1,
            reservationId: -1,
            priority: 0,
            queueWaitMs: null,
            concurrencyGroup: null,
            laneFamily: null,
          },
        });

        assert.deepEqual(scopes, [undefined], 'no scope is sent');
      });

      test('two passes over the same realm do not share a scope', async function (assert) {
        let first = jobInfo();
        let second = jobInfo();
        let firstScopes = await scopesForPass({
          spawningJobId: first.jobId,
          info: first,
          spawner: { baseGeneration: 1, generation: 2 },
        });
        let secondScopes = await scopesForPass({
          spawningJobId: second.jobId,
          info: second,
          spawner: { baseGeneration: 2, generation: 3 },
        });

        assert.notDeepEqual(
          firstScopes,
          secondScopes,
          'a later pass renders under its own scope, so the write it exists to observe cannot be answered from what the earlier pass left resident',
        );
      });
    });

    // This pass reads each file's source to decide whether it is a card, and
    // hands that same source to the visit so the render builds its model from
    // it instead of fetching the instance's source again. The hand-off is
    // destructured by name at every hop, so dropping it anywhere leaves the
    // render fetching — which still produces correct HTML and fails nothing.
    // This job never runs `render.meta`, so `cardSourceFrom` never reaches a
    // row for it either: the visit args are the only place the hop is
    // observable at all.
    module('card source', function () {
      function cardSourceRecordingPrerenderer(
        recorded: (CardSourceVisitArgs | undefined)[],
      ) {
        return {
          async prerenderVisit(args: { cardSource?: CardSourceVisitArgs }) {
            recorded.push(args.cardSource);
            return {
              fileRender: {
                isolatedHTML: '<pre>rendered</pre>',
                headHTML: null,
                atomHTML: null,
                embeddedHTML: null,
                fittedHTML: null,
                iconHTML: null,
                markdown: null,
              },
            };
          },
          async prerenderModule() {
            throw new Error('not used by the prerender-html pass');
          },
          async runCommand() {
            throw new Error('not used by the prerender-html pass');
          },
        } as unknown as Prerenderer;
      }

      async function cardSourceForPass(
        url: string,
        source: string,
      ): Promise<(CardSourceVisitArgs | undefined)[]> {
        let recorded: (CardSourceVisitArgs | undefined)[] = [];
        await runPassAt({
          realmURL: new URL(testRealm),
          changes: [{ url, operation: 'update' }],
          generation: 2,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          ...noPreWarmDeps,
          indexWriter,
          virtualNetwork,
          reader: stubReader(new Map([[url, source]])),
          prerenderer: cardSourceRecordingPrerenderer(recorded),
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
        });
        return recorded;
      }

      test("a card instance's visit carries the source this pass read", async function (assert) {
        let url = `${testRealm}carries-source.json`;
        let source = JSON.stringify({
          data: {
            type: 'card',
            meta: { adoptsFrom: { module: `${testRealm}pine`, name: 'Pine' } },
          },
        });

        let recorded = await cardSourceForPass(url, source);

        assert.strictEqual(recorded.length, 1, 'one visit');
        assert.strictEqual(
          recorded[0]?.source,
          source,
          'the bytes this pass read are the bytes the visit carries',
        );
        assert.strictEqual(
          recorded[0]?.realmURL,
          testRealm,
          "the visit's realm travels with them, since a render has no response header to learn it from",
        );
        assert.strictEqual(
          typeof recorded[0]?.lastModified,
          'number',
          'and the modified time the card branch would otherwise read off its own response',
        );
      });

      test('a .json file that is not a card instance carries no source', async function (assert) {
        // Nothing renders it through the card branch, so there is nothing for a
        // stash to feed — and sending one would put bytes on the wire that no
        // consumer reads.
        let url = `${testRealm}not-a-card.json`;
        let recorded = await cardSourceForPass(
          url,
          JSON.stringify({ hello: 'world' }),
        );

        assert.strictEqual(recorded.length, 1, 'one visit');
        assert.strictEqual(
          recorded[0],
          undefined,
          'the visit carries no card source',
        );
      });
    });

    module('progress reporting', function () {
      function stubPrerenderer(
        visit: (url: string) => void = () => {},
      ): Prerenderer {
        return {
          async prerenderVisit(args) {
            visit(args.url);
            return {
              fileRender: {
                isolatedHTML: '<pre>rendered</pre>',
                headHTML: null,
                atomHTML: null,
                embeddedHTML: null,
                fittedHTML: null,
                iconHTML: null,
                markdown: null,
              },
            };
          },
          async prerenderModule() {
            throw new Error('not used by the prerender-html pass');
          },
          async runCommand() {
            throw new Error('not used by the prerender-html pass');
          },
        };
      }

      test('the pass reports started / file-visited / finished with the real totals', async function (assert) {
        let events: IndexingProgressEvent[] = [];
        let visited: string[] = [];
        let info = jobInfo();
        await runPassAt({
          realmURL: new URL(testRealm),
          changes: [
            { url: `${testRealm}a.txt`, operation: 'update' },
            // Duplicate of the first URL — deduped out of the total.
            { url: `${testRealm}a.txt`, operation: 'update' },
            { url: `${testRealm}b.txt`, operation: 'update' },
            // File missing on disk — never reaches the prerenderer, but
            // still advances the counter.
            { url: `${testRealm}missing.txt`, operation: 'update' },
            // Deletion — never visited, still advances the counter.
            { url: `${testRealm}gone.txt`, operation: 'delete' },
          ],
          generation: 1,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          indexWriter,
          virtualNetwork,
          reader: stubReader(
            new Map([
              [`${testRealm}a.txt`, 'alpha'],
              [`${testRealm}b.txt`, 'beta'],
            ]),
          ),
          prerenderer: stubPrerenderer((url) => visited.push(url)),
          auth: () => 'test-auth',
          jobInfo: info,
          onProgress: (event) => events.push(event),
          ...noPreWarmDeps,
        });

        assert.deepEqual(
          visited,
          [`${testRealm}a.txt`, `${testRealm}b.txt`],
          'only readable update URLs reach the prerenderer',
        );

        let [started, ...rest] = events;
        let finished = rest.pop();
        assert.deepEqual(
          started,
          {
            type: 'indexing-started',
            realmURL: testRealm,
            jobId: info.jobId,
            reservationId: info.reservationId,
            jobType: 'prerender_html',
            totalFiles: 4,
            files: [],
          },
          'started carries the deduped total, the job-type label, and the reservation a heartbeat is keyed by',
        );
        assert.deepEqual(
          rest.map((e) => [e.type, e.url, e.filesCompleted, e.totalFiles]),
          [
            ['file-visited', `${testRealm}a.txt`, 1, 4],
            ['file-visited', `${testRealm}b.txt`, 2, 4],
            ['file-visited', `${testRealm}missing.txt`, 3, 4],
            ['file-visited', `${testRealm}gone.txt`, 4, 4],
          ],
          'every URL in the set advances the counter — rendered, missing, and deleted alike',
        );
        assert.strictEqual(finished?.type, 'indexing-finished');
        assert.strictEqual(
          finished?.stats?.filesIndexed,
          2,
          'finished carries the pass stats',
        );
      });

      test('a visit failure is isolated to its URL and the stream still reaches indexing-finished', async function (assert) {
        let events: IndexingProgressEvent[] = [];
        let prerenderer: Prerenderer = {
          ...stubPrerenderer(),
          async prerenderVisit() {
            throw new Error('renderer died');
          },
        };
        let { stats } = await runPassAt({
          realmURL: new URL(testRealm),
          changes: [{ url: `${testRealm}a.txt`, operation: 'update' }],
          generation: 1,
          loaderEpoch: 'epoch-a',
          spawningJobId: null,
          indexWriter,
          virtualNetwork,
          reader: stubReader(new Map([[`${testRealm}a.txt`, 'alpha']])),
          prerenderer,
          auth: () => 'test-auth',
          jobInfo: jobInfo(),
          onProgress: (event) => events.push(event),
          ...noPreWarmDeps,
        });
        assert.deepEqual(
          events.map((e) => e.type),
          ['indexing-started', 'file-visited', 'indexing-finished'],
          'the failed URL still advances the stream to completion',
        );
        assert.strictEqual(
          stats.fileErrors,
          1,
          'the failure is recorded as a file error rather than rejecting the pass',
        );
        let row = await productionRow(`${testRealm}a.txt`, 'file');
        assert.ok(
          row.error_doc?.message?.includes('renderer died'),
          'the failure is persisted as an error row so the batch swap still lands',
        );
      });
    });
  });
});

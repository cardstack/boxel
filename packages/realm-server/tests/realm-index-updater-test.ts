import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  Deferred,
  Job,
  RealmIndexUpdater,
  identityResultMapper,
  automationInitiatedPriority,
  makeQueueWaiter,
  systemInitiatedPriority,
  userInitiatedPriority,
  type DBAdapter,
  type IndexChange,
  type PgPrimitive,
  type QueuePublisher,
  type Realm,
} from '@cardstack/runtime-common';
import {
  indexingFanOutLane,
  indexingWriterLane,
} from '@cardstack/runtime-common/jobs/indexing';
import {
  prerenderHtmlLaneFollowing,
  prerenderHtmlWriterLane,
} from '@cardstack/runtime-common/jobs/prerender-html';

const realmURL = 'http://127.0.0.1:4444/test/';

// The serialized shape a worker-side ENOENT lands in the jobs table with —
// a plain object, not an Error instance.
const serializedWorkerError: PgPrimitive = {
  code: 'ENOENT',
  syscall: 'open',
  path: '/tmp/realm/doomed.txt',
  errno: -2,
};

function makeStubRealm(url: string = realmURL): Realm {
  return {
    url,
    getRealmOwnerUsername: async () => 'test_user',
  } as unknown as Realm;
}

// Mirrors the pg-queue publish path closely enough to exercise the waiter
// plumbing: the job's deferred is settled through makeQueueWaiter with the
// caller-provided mapResult, exactly as a real queue does when a worker
// resolves or rejects the job. Jobs are numbered in publish order from 1.
function makeStubQueue() {
  let waiters: ReturnType<typeof makeQueueWaiter>[] = [];
  // The lane each job was published to, in publish order.
  let lanes: { concurrencyGroup: string | null; laneFamily?: string | null }[] =
    [];
  let priorities: (number | undefined)[] = [];
  let queue: QueuePublisher = {
    publish: async <TResult>(args: {
      concurrencyGroup: string | null;
      laneFamily?: string | null;
      priority?: number;
      mapResult?: (result: PgPrimitive) => TResult;
    }) => {
      lanes.push({
        concurrencyGroup: args.concurrencyGroup,
        laneFamily: args.laneFamily,
      });
      priorities.push(args.priority);
      let deferred = new Deferred<TResult>();
      waiters.push(
        makeQueueWaiter(
          deferred,
          args.mapResult ??
            (identityResultMapper as (result: PgPrimitive) => TResult),
        ),
      );
      return new Job(waiters.length, deferred);
    },
    destroy: async () => {},
  };
  return { queue, waiters, lanes, priorities };
}

// A definition phase the test settles by hand, recording the module changes
// each run was handed as `<operation> <url>`.
function makeControlledDefinitionPhase() {
  let runs: { moduleChanges: string[]; done: Deferred<void> }[] = [];
  let definitionPhase = (moduleChanges: IndexChange[]) => {
    let done = new Deferred<void>();
    runs.push({
      moduleChanges: moduleChanges.map(
        ({ url, operation }) => `${operation} ${url.href}`,
      ),
      done,
    });
    return done.promise;
  };
  return { definitionPhase, runs };
}

// Lets an enqueue that is parked on its definition phase reach that phase.
async function settleMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function settleMicrotasksAndUnhandledRejections() {
  // unhandledRejection fires on a macrotask boundary after the rejection is
  // left without a handler, so a timer tick is needed before asserting none
  // fired.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

module(basename(import.meta.filename), function (hooks) {
  let unhandledRejections: unknown[] = [];
  let captureUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  hooks.beforeEach(function () {
    unhandledRejections = [];
    process.on('unhandledRejection', captureUnhandledRejection);
  });

  hooks.afterEach(function () {
    process.off('unhandledRejection', captureUnhandledRejection);
  });

  test('a failing job rejects settled with a real Error carrying the serialized detail', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}doomed.txt`),
    ]);
    waiters[0].rejectFromResult(serializedWorkerError);

    let settledError: unknown;
    try {
      await settled;
    } catch (e) {
      settledError = e;
    }
    assert.true(
      settledError instanceof Error,
      'settled rejects with an Error instance, not a plain object',
    );
    assert.true(
      (settledError as Error).message.includes('ENOENT'),
      `the Error message carries the serialized worker error detail: ${
        (settledError as Error).message
      }`,
    );
  });

  test('a failing job left fire-and-forget does not produce an unhandled rejection', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    // The deferred-indexing path attaches a catch to `settled` but nothing
    // ever awaits the quiescence gate. The gate must not reject: a rejecting
    // gate with no listener is an unhandled rejection, which aborts native
    // Node and fails any vitest/qunit run that polices unhandled errors.
    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}doomed.txt`),
    ]);
    settled.catch(() => {});

    waiters[0].rejectFromResult(serializedWorkerError);
    await settleMicrotasksAndUnhandledRejections();

    assert.deepEqual(
      unhandledRejections,
      [],
      'no unhandled rejection escapes the fire-and-forget path',
    );
    assert.strictEqual(
      updater.incrementalIndexing(),
      undefined,
      'the gate is drained after the job fails',
    );
  });

  test('the quiescence gate resolves even when the job fails', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}doomed.txt`),
    ]);
    settled.catch(() => {});
    let gate = updater.incrementalIndexing();
    assert.notStrictEqual(gate, undefined, 'gate reflects the in-flight job');

    waiters[0].rejectFromResult(serializedWorkerError);

    // Resolves rather than rejects: the gate reports quiescence, not success.
    await gate;
    assert.strictEqual(
      updater.incrementalIndexing(),
      undefined,
      'gate is drained once the failed job settles',
    );
  });

  test('a pre-enqueue publish failure rejects enqueueUpdate and cleans up the gate', async function (assert) {
    let queue: QueuePublisher = {
      publish: async () => {
        throw new Error('durable enqueue failed');
      },
      destroy: async () => {},
    };
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    await assert.rejects(
      updater.enqueueUpdate([new URL(`${realmURL}doomed.txt`)]),
      /durable enqueue failed/,
      'the caller hears about a failed enqueue via the method throw',
    );
    await settleMicrotasksAndUnhandledRejections();

    assert.deepEqual(
      unhandledRejections,
      [],
      'no unhandled rejection escapes the pre-enqueue failure path',
    );
    assert.strictEqual(
      updater.incrementalIndexing(),
      undefined,
      'the gate is cleaned up after a failed enqueue',
    );
  });

  test('incrementalIndexingInitiatedBy scopes the gate to the tagged user', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate(
      [new URL(`${realmURL}doomed.txt`)],
      { initiatedBy: '@test-writer:localhost' },
    );
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingInitiatedBy('@test-writer:localhost'),
      undefined,
      "the writer's own gate reflects their in-flight job",
    );
    assert.strictEqual(
      updater.incrementalIndexingInitiatedBy('@test-bystander:localhost'),
      undefined,
      "another user's gate does not see the job",
    );
    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'the unscoped gate still covers every pending job',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();

    assert.strictEqual(
      updater.incrementalIndexingInitiatedBy('@test-writer:localhost'),
      undefined,
      "the writer's gate is drained once the job settles",
    );
  });

  test('an untagged job is invisible to every user-scoped gate', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}doomed.txt`),
    ]);
    settled.catch(() => {});

    assert.strictEqual(
      updater.incrementalIndexingInitiatedBy('@test-writer:localhost'),
      undefined,
      'a system-originated job never blocks a user-scoped gate',
    );
    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'the unscoped gate covers the untagged job',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test("a writer's pass over cards holds their reads only until it has outlived the hold", async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });
    let writer = '@test-writer:localhost';
    let holdsForMs = 300;

    let { settled } = await updater.enqueueUpdate(
      [new URL(`${realmURL}Person/mango.json`)],
      { initiatedBy: writer },
    );
    settled.catch(() => {});

    let held = updater.incrementalIndexingInitiatedBy(writer, { holdsForMs });
    assert.notStrictEqual(
      held,
      undefined,
      'a pass younger than the hold holds',
    );
    let outcome = await Promise.race([
      held!.then(() => 'released'),
      new Promise((resolve) =>
        setTimeout(() => resolve('still held'), holdsForMs * 10),
      ),
    ]);
    assert.strictEqual(
      outcome,
      'released',
      'the hold ends once the pass is as old as the hold, though the pass has not landed',
    );
    // Clear of the hold's own deadline, which a timer can reach a millisecond
    // before the clock does.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.notStrictEqual(
      updater.incrementalIndexingInitiatedBy(writer),
      undefined,
      'the pass is still in flight',
    );
    assert.strictEqual(
      updater.incrementalIndexingInitiatedBy(writer, { holdsForMs }),
      undefined,
      'a pass older than the hold holds no later read',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test("a save queued behind a writer's long pass holds no read, while a pass in their other lane keeps its own hold", async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase: async () => {},
    });
    let writer = '@test-writer:localhost';
    let holdsForMs = 300;

    let first = await updater.enqueueUpdate(
      [new URL(`${realmURL}Person/mango.json`)],
      { initiatedBy: writer },
    );
    first.settled.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, holdsForMs + 50));

    let second = await updater.enqueueUpdate(
      [new URL(`${realmURL}Person/van-gogh.json`)],
      { initiatedBy: writer },
    );
    second.settled.catch(() => {});
    assert.strictEqual(
      updater.incrementalIndexingInitiatedBy(writer, { holdsForMs }),
      undefined,
      'a save queued behind a pass already past its hold holds no read',
    );

    let modulePass = await updater.enqueueUpdate(
      [new URL(`${realmURL}person.gts`)],
      { initiatedBy: writer },
    );
    modulePass.settled.catch(() => {});
    let held = updater.incrementalIndexingInitiatedBy(writer, { holdsForMs });
    assert.notStrictEqual(
      held,
      undefined,
      "a pass in the writer's fan-out lane, which runs beside their own lane, holds for its own budget",
    );
    assert.false(
      await held!,
      'and reports that its hold ended before it landed',
    );

    for (let waiter of waiters) {
      waiter.rejectFromResult(serializedWorkerError);
    }
    await updater.incrementalIndexing();
  });

  test('a hold reports its passes landed when they do, whatever the writer registers during it', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });
    let writer = '@test-writer:localhost';
    let holdsForMs = 10_000;

    let first = await updater.enqueueUpdate(
      [new URL(`${realmURL}Person/mango.json`)],
      { initiatedBy: writer },
    );
    first.settled.catch(() => {});
    let held = updater.incrementalIndexingInitiatedBy(writer, { holdsForMs });
    assert.notStrictEqual(held, undefined, 'the pending pass holds');

    let second = await updater.enqueueUpdate(
      [new URL(`${realmURL}Person/van-gogh.json`)],
      { initiatedBy: writer },
    );
    second.settled.catch(() => {});
    waiters[0].rejectFromResult(serializedWorkerError);

    // A hold still open after the wait counts as a failure, as does one that
    // reports its pass did not land.
    let landed = await Promise.race([
      held!,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    assert.true(
      landed,
      'the hold ends when the pass it waited on lands, and reports it landed, though a later pass of the writer is still pending',
    );

    waiters[1].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('an instance-only pass is outside the write-path gate', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}Person/mango.json`),
    ]);
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'the pass really is in flight — the wide gate sees it',
    );
    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'a fan-out that touched no module gates no writer',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a pass that wrote a module holds the write-path gate', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}person.gts`),
    ]);
    settled.catch(() => {});

    let gate = updater.incrementalIndexingAffectingStaging();
    assert.notStrictEqual(
      gate,
      undefined,
      'a module write is what a staging write waits for',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await gate;

    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the gate drains once the module pass settles',
    );
  });

  test('a module pass holds the write-path gate only until its definition phase has run', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let enqueued = updater.enqueueChanges([
      { url: new URL(`${realmURL}person.gts`), operation: 'delete' },
      { url: new URL(`${realmURL}employee.gts`), operation: 'update' },
      { url: new URL(`${realmURL}Person/mango.json`), operation: 'delete' },
    ]);
    await settleMicrotasks();

    assert.deepEqual(
      runs.map(({ moduleChanges }) => moduleChanges),
      [[`delete ${realmURL}person.gts`, `update ${realmURL}employee.gts`]],
      'the phase is handed the module changes alone, each with its operation',
    );
    let gate = updater.incrementalIndexingAffectingStaging();
    assert.notStrictEqual(
      gate,
      undefined,
      'a staging write waits while the definitions may still be the old ones',
    );
    assert.strictEqual(
      waiters.length,
      0,
      'the pass is published once its definition phase has run',
    );

    runs[0].done.fulfill();
    let { settled } = await enqueued;
    settled.catch(() => {});
    await gate;

    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the definitions are in force, so the fan-out gates no writer',
    );
    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'while the pass really is still re-indexing the dependents',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a write that reads index rows waits for a module pass to settle, not just for its definition phase', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let instanceOnly = await updater.enqueueChanges([
      { url: new URL(`${realmURL}Person/mango.json`), operation: 'update' },
    ]);
    instanceOnly.settled.catch(() => {});
    assert.strictEqual(
      updater.incrementalIndexingAffectingIndexedValues(),
      undefined,
      "an instance-only pass leaves the row it is about to rewrite to other cards' eventual consistency",
    );

    let enqueued = updater.enqueueChanges([
      { url: new URL(`${realmURL}person.gts`), operation: 'update' },
    ]);
    await settleMicrotasks();
    runs[0].done.fulfill();
    let { settled } = await enqueued;
    settled.catch(() => {});
    await updater.incrementalIndexingAffectingStaging();

    let gate = updater.incrementalIndexingAffectingIndexedValues();
    assert.notStrictEqual(
      gate,
      undefined,
      "the module's dependents still hold what the old module computed",
    );

    waiters[1].rejectFromResult(serializedWorkerError);
    await gate;
    assert.strictEqual(
      updater.incrementalIndexingAffectingIndexedValues(),
      undefined,
      'the gate drains once the module pass settles',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a pass is queued at the priority it is given, and at the user tier without one', async function (assert) {
    let { queue, waiters, priorities } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    for (let opts of [undefined, { priority: systemInitiatedPriority }]) {
      (
        await updater.enqueueUpdate(
          [new URL(`${realmURL}Person/mango.json`)],
          opts,
        )
      ).settled.catch(() => {});
    }

    assert.deepEqual(priorities, [
      userInitiatedPriority,
      systemInitiatedPriority,
    ]);
    for (let waiter of waiters) {
      waiter.rejectFromResult(serializedWorkerError);
    }
    await updater.incrementalIndexing();
  });

  test('a module pass queued at the system tier holds a write that reads index rows only through its definition phase', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let enqueued = updater.enqueueUpdate([new URL(`${realmURL}person.gts`)], {
      priority: systemInitiatedPriority,
    });
    await settleMicrotasks();
    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the definitions may still be the old ones',
    );

    runs[0].done.fulfill();
    let { settled } = await enqueued;
    settled.catch(() => {});
    await updater.incrementalIndexingAffectingStaging();

    assert.strictEqual(
      updater.incrementalIndexingAffectingIndexedValues(),
      undefined,
      'the pass can sit behind a backlog, so no write waits for it to land',
    );
    assert.strictEqual(
      updater.incrementalIndexingAffectingIndexedValues({
        dependsOnModules: {
          modules: new Set([`${realmURL}person`]),
          asOf: 0,
        },
      }),
      undefined,
      'nor does one that depends on the module',
    );
    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'while the pass is still pending',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a module pass queued at the automation tier holds a write that reads index rows until it lands', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let enqueued = updater.enqueueUpdate([new URL(`${realmURL}person.gts`)], {
      priority: automationInitiatedPriority,
    });
    await settleMicrotasks();
    runs[0].done.fulfill();
    let { settled } = await enqueued;
    settled.catch(() => {});
    await updater.incrementalIndexingAffectingStaging();

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingIndexedValues(),
      undefined,
      'its definition phase is over, and the write still waits for the pass',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a write narrowed to its modules waits for every module pass registered after its read', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let unrelated = updater.enqueueChanges([
      { url: new URL(`${realmURL}pet.gts`), operation: 'update' },
    ]);
    await settleMicrotasks();
    runs[0].done.fulfill();
    (await unrelated).settled.catch(() => {});
    await updater.incrementalIndexingAffectingStaging();

    // The cards the write reads were built from person.gts alone, as read
    // with the pass over pet.gts already registered.
    let { asOf } = updater.modulePassesPending();
    let dependsOnModules = {
      modules: new Set([`${realmURL}person`]),
      asOf,
    };
    assert.strictEqual(
      updater.incrementalIndexingAffectingIndexedValues({ dependsOnModules }),
      undefined,
      "a pass the read saw, over a module the cards don't use, holds nothing once its definitions are in force",
    );

    // A pass registered after the read can be over an import the read could
    // not see, so it is waited for whatever module it names.
    let later = updater.enqueueChanges([
      { url: new URL(`${realmURL}toy.gts`), operation: 'update' },
    ]);
    await settleMicrotasks();
    runs[1].done.fulfill();
    (await later).settled.catch(() => {});
    await updater.incrementalIndexingAffectingStaging();

    let gate = updater.incrementalIndexingAffectingIndexedValues({
      dependsOnModules,
    });
    assert.notStrictEqual(
      gate,
      undefined,
      'the write waits for the pass registered after its read',
    );

    waiters[1].rejectFromResult(serializedWorkerError);
    await gate;
    assert.strictEqual(
      updater.incrementalIndexingAffectingIndexedValues({ dependsOnModules }),
      undefined,
      'the gate drains once that pass settles, with the earlier unrelated pass still running',
    );
    assert.notStrictEqual(updater.incrementalIndexing(), undefined);

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a failed definition phase leaves the pass holding the gate until it settles', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let enqueued = updater.enqueueChanges([
      { url: new URL(`${realmURL}person.gts`), operation: 'delete' },
    ]);
    await settleMicrotasks();
    runs[0].done.reject(new Error('the definition cache could not be reached'));
    let { settled } = await enqueued;
    settled.catch(() => {});

    let gate = updater.incrementalIndexingAffectingStaging();
    assert.notStrictEqual(
      gate,
      undefined,
      "a write waits for the pass, whose own invalidation re-establishes what the phase couldn't",
    );
    assert.strictEqual(waiters.length, 1, 'the pass is published all the same');

    waiters[0].rejectFromResult(serializedWorkerError);
    await gate;
    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the gate drains once the pass settles',
    );
  });

  test("a module pass that also carries the realm's config document holds the gate until it settles", async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });

    let enqueued = updater.enqueueChanges([
      { url: new URL(`${realmURL}person.gts`), operation: 'delete' },
      { url: new URL(`${realmURL}realm.json`), operation: 'update' },
    ]);
    await settleMicrotasks();
    runs[0].done.fulfill();
    let { settled } = await enqueued;
    settled.catch(() => {});

    let gate = updater.incrementalIndexingAffectingStaging();
    assert.notStrictEqual(
      gate,
      undefined,
      "the config document's row lands only when the whole pass commits",
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await gate;
    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the gate drains once the pass settles',
    );
  });

  test("a pass over changed modules runs in the writer's fan-out lane, and other passes in the writer's own lane", async function (assert) {
    let { queue, waiters, lanes } = makeStubQueue();
    let { definitionPhase, runs } = makeControlledDefinitionPhase();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
      definitionPhase,
    });
    let writer = '@writer:localhost';

    let modulePass = updater.enqueueUpdate([new URL(`${realmURL}person.gts`)], {
      initiatedBy: writer,
    });
    await settleMicrotasks();
    runs[0].done.fulfill();
    (await modulePass).settled.catch(() => {});
    (
      await updater.enqueueUpdate([new URL(`${realmURL}Person/mango.json`)], {
        initiatedBy: writer,
      })
    ).settled.catch(() => {});
    (
      await updater.enqueueUpdate([new URL(`${realmURL}realm.json`)], {
        initiatedBy: writer,
      })
    ).settled.catch(() => {});

    assert.deepEqual(
      lanes,
      [
        {
          concurrencyGroup: `indexing:${realmURL}#user:${writer}#fan-out`,
          laneFamily: `indexing:${realmURL}`,
        },
        {
          concurrencyGroup: `indexing:${realmURL}#user:${writer}`,
          laneFamily: `indexing:${realmURL}`,
        },
        {
          concurrencyGroup: `indexing:${realmURL}#user:${writer}`,
          laneFamily: `indexing:${realmURL}`,
        },
      ],
      "so the writer's next save does not queue behind the module's dependents",
    );

    for (let waiter of waiters) {
      waiter.rejectFromResult(serializedWorkerError);
    }
    await updater.incrementalIndexing();
  });

  test("the render work a fan-out spawns follows the writer's own render lane", function (assert) {
    let writer = '@writer:localhost';
    assert.deepEqual(
      prerenderHtmlLaneFollowing(
        realmURL,
        indexingFanOutLane(realmURL, writer),
      ),
      prerenderHtmlWriterLane(realmURL, writer),
      "a writer's fan-out renders where a hold on the writer's render lane covers it",
    );
    assert.deepEqual(
      prerenderHtmlLaneFollowing(realmURL, indexingFanOutLane(realmURL, null)),
      prerenderHtmlWriterLane(realmURL, null),
      "and so does the owner's",
    );
    assert.deepEqual(
      prerenderHtmlLaneFollowing(
        realmURL,
        indexingWriterLane(realmURL, writer),
      ),
      prerenderHtmlWriterLane(realmURL, writer),
      "a writer's own pass renders in the writer's render lane",
    );
  });

  test('a module removal holds the write-path gate as a module write does', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate(
      [new URL(`${realmURL}person.gts`)],
      { delete: true },
    );
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'a module that is gone changes what resolves just as one that moved does',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a change set that mixes a module with instances holds the gate', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueChanges([
      { url: new URL(`${realmURL}Person/mango.json`), operation: 'update' },
      { url: new URL(`${realmURL}person.gts`), operation: 'update' },
    ]);
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'one module anywhere in the change set is enough',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('an instance-only pass does not keep the write-path gate open after a module pass settles', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let modulePass = await updater.enqueueUpdate([
      new URL(`${realmURL}person.gts`),
    ]);
    modulePass.settled.catch(() => {});
    let instancePass = await updater.enqueueUpdate([
      new URL(`${realmURL}Person/mango.json`),
    ]);
    instancePass.settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the module pass holds the gate',
    );

    // Only the module pass settles; the instance pass stays in flight. Awaited
    // through the job's own promise rather than through the gate: a gate that
    // was not narrowed would never resolve here, and a test that hangs says
    // less than one that fails on the next assertion.
    waiters[0].rejectFromResult(serializedWorkerError);
    await modulePass.settled.catch(() => {});

    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the write path is released while the instance fan-out is still running',
    );
    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'and the instance fan-out really is still running',
    );

    waiters[1].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test("a pass that wrote the realm's config document holds the write-path gate", async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    // Not an executable, but a staging batch resolves the realm's settings
    // partly out of this card's index row, and that row wins over the copy
    // read off disk.
    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}realm.json`),
    ]);
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'a config write is waited for even though it touches no module',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();

    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'and the gate drains once it settles',
    );
  });

  test("removing the realm's config document holds the write-path gate", async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    // The settings a batch resolves come from this document's index row, so a
    // removal moves them exactly as a write does — the row is about to go.
    let { settled } = await updater.enqueueUpdate(
      [new URL(`${realmURL}realm.json`)],
      { delete: true },
    );
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'a config removal is waited for as a config write is',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('a card whose path merely ends in realm.json does not hold the gate', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    // The realm's config document is the one at the realm root. A card stored
    // under that name somewhere below it is an ordinary instance.
    let { settled } = await updater.enqueueUpdate([
      new URL(`${realmURL}nested/realm.json`),
    ]);
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexing(),
      undefined,
      'the pass really is in flight',
    );
    assert.strictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'matching on name alone would have held the gate here',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  test('the config document is recognized however the realm URL is spelled', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    // A base without a trailing slash. Resolving 'realm.json' against it
    // relatively would land a path segment up, at http://127.0.0.1:4444/,
    // and the gate would match a URL no change set ever contains — holding
    // for nothing, silently, with every other test still green.
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm('http://127.0.0.1:4444/test'),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { settled } = await updater.enqueueUpdate([
      new URL('http://127.0.0.1:4444/test/realm.json'),
    ]);
    settled.catch(() => {});

    assert.notStrictEqual(
      updater.incrementalIndexingAffectingStaging(),
      undefined,
      'the config document is found from a base with no trailing slash',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await updater.incrementalIndexing();
  });

  // The pending time is wall-clock, so it is normalized out of the assertion.
  function describePasses(updater: RealmIndexUpdater) {
    return updater
      .describeIndexing()
      .map((pass) => pass.replace(/pending \d+s/, 'pending Ns'));
  }

  test('describeIndexing names each pending pass by its job, type and files until it settles', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    assert.deepEqual(describePasses(updater), [], 'nothing is pending');

    let first = await updater.enqueueUpdate([new URL(`${realmURL}person.gts`)]);
    first.settled.catch(() => {});
    let second = await updater.enqueueUpdate([
      new URL(`${realmURL}Person/1.json`),
      new URL(`${realmURL}Person/2.json`),
    ]);
    second.settled.catch(() => {});

    assert.deepEqual(
      describePasses(updater),
      [
        `job 1 (incremental-index, 1 file: ${realmURL}person.gts, pending Ns)`,
        `job 2 (incremental-index, 2 files, first ${realmURL}Person/1.json, pending Ns)`,
      ],
      'each pass is named by its queue job and the files it indexes',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await first.settled.catch(() => {});
    assert.deepEqual(
      describePasses(updater),
      [
        `job 2 (incremental-index, 2 files, first ${realmURL}Person/1.json, pending Ns)`,
      ],
      'a settled pass is no longer named',
    );

    waiters[1].rejectFromResult(serializedWorkerError);
    await second.settled.catch(() => {});
    assert.deepEqual(describePasses(updater), [], 'nothing is pending');
  });

  test('describeIndexing names a pass whose enqueue has not landed yet, then its job', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let enqueued = updater.enqueueUpdate([new URL(`${realmURL}person.gts`)]);
    assert.deepEqual(
      describePasses(updater),
      [
        `job not yet enqueued (incremental-index, 1 file: ${realmURL}person.gts, pending Ns)`,
      ],
      'the pass is named before the queue has given it a job',
    );

    let { settled } = await enqueued;
    settled.catch(() => {});
    assert.deepEqual(
      describePasses(updater),
      [`job 1 (incremental-index, 1 file: ${realmURL}person.gts, pending Ns)`],
      'the pass is named by its job once enqueued',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await settled.catch(() => {});
    assert.deepEqual(describePasses(updater), [], 'nothing is pending');
  });

  test('describeIndexing names a pending from-scratch pass', async function (assert) {
    let { queue, waiters } = makeStubQueue();
    let updater = new RealmIndexUpdater({
      realm: makeStubRealm(),
      dbAdapter: {} as DBAdapter,
      queue,
    });

    let { published, completed } = updater.publishFullIndex();
    completed.catch(() => {});
    await published;
    assert.deepEqual(
      describePasses(updater),
      ['job 1 (from-scratch-index, pending Ns)'],
      'the from-scratch pass is named alongside the incremental ones',
    );

    waiters[0].rejectFromResult(serializedWorkerError);
    await completed.catch(() => {});
    assert.deepEqual(describePasses(updater), [], 'nothing is pending');
  });
});

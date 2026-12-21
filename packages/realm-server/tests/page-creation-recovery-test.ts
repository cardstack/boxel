import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  PageCreationRecovery,
  type PageCreationRecoveryHooks,
} from '../prerender/page-creation-recovery.ts';

interface Recorded {
  probes: number;
  refills: number;
  restarts: number;
}

function makeHooks(overrides: Partial<PageCreationRecoveryHooks> = {}): {
  hooks: PageCreationRecoveryHooks;
  calls: Recorded;
} {
  let calls: Recorded = { probes: 0, refills: 0, restarts: 0 };
  let hooks: PageCreationRecoveryHooks = {
    failingSince: () => 1,
    isBlocked: () => false,
    browserAnswers: async () => true,
    refill: () => true,
    restart: async () => {},
    ...overrides,
  };
  let { browserAnswers, refill, restart } = hooks;
  hooks.browserAnswers = async () => {
    calls.probes++;
    return await browserAnswers();
  };
  hooks.refill = () => {
    calls.refills++;
    return refill();
  };
  hooks.restart = async () => {
    calls.restarts++;
    await restart();
  };
  return { hooks, calls };
}

module(basename(import.meta.filename), function () {
  test('refills when the browser answers', async function (assert) {
    let { hooks, calls } = makeHooks();
    let outcome = await new PageCreationRecovery(hooks).run();
    assert.strictEqual(outcome, 'refilled');
    assert.deepEqual(calls, { probes: 1, refills: 1, restarts: 0 });
  });

  test('restarts the browser when it does not answer', async function (assert) {
    let { hooks, calls } = makeHooks({ browserAnswers: async () => false });
    let outcome = await new PageCreationRecovery(hooks).run();
    assert.strictEqual(outcome, 'restarted');
    assert.deepEqual(calls, { probes: 1, refills: 0, restarts: 1 });
  });

  test('does nothing while page creation works', async function (assert) {
    let { hooks, calls } = makeHooks({ failingSince: () => undefined });
    let outcome = await new PageCreationRecovery(hooks).run();
    assert.strictEqual(outcome, 'not-failing');
    assert.deepEqual(calls, { probes: 0, refills: 0, restarts: 0 });
  });

  test('does nothing while blocked', async function (assert) {
    let { hooks, calls } = makeHooks({ isBlocked: () => true });
    let outcome = await new PageCreationRecovery(hooks).run();
    assert.strictEqual(outcome, 'blocked');
    assert.deepEqual(calls, { probes: 0, refills: 0, restarts: 0 });
  });

  test('a call while a recovery runs does not probe again', async function (assert) {
    let releaseProbe!: (answers: boolean) => void;
    let { hooks, calls } = makeHooks({
      browserAnswers: () =>
        new Promise<boolean>((resolve) => (releaseProbe = resolve)),
    });
    let recovery = new PageCreationRecovery(hooks);
    let first = recovery.run();
    assert.strictEqual(await recovery.run(), 'in-flight');
    releaseProbe(false);
    assert.strictEqual(await first, 'restarted');
    assert.deepEqual(calls, { probes: 1, refills: 0, restarts: 1 });

    let next = recovery.run();
    releaseProbe(true);
    assert.strictEqual(
      await next,
      'refilled',
      'a later call runs once the earlier recovery has finished',
    );
  });

  test('a pool that recovers during the probe is left alone', async function (assert) {
    let failing = true;
    let { hooks, calls } = makeHooks({
      failingSince: () => (failing ? 1 : undefined),
      browserAnswers: async () => {
        failing = false;
        return false;
      },
    });
    let outcome = await new PageCreationRecovery(hooks).run();
    assert.strictEqual(outcome, 'not-failing');
    assert.deepEqual(calls, { probes: 1, refills: 0, restarts: 0 });
  });

  test('a restart begun during the probe is not doubled', async function (assert) {
    let blocked = false;
    let { hooks, calls } = makeHooks({
      isBlocked: () => blocked,
      browserAnswers: async () => {
        blocked = true;
        return false;
      },
    });
    let outcome = await new PageCreationRecovery(hooks).run();
    assert.strictEqual(outcome, 'blocked');
    assert.deepEqual(calls, { probes: 1, refills: 0, restarts: 0 });
  });

  test('restarts a browser that answers once refills leave page creation failing', async function (assert) {
    let { hooks, calls } = makeHooks();
    let recovery = new PageCreationRecovery(hooks, {
      refillsBeforeRestart: 2,
    });
    assert.strictEqual(await recovery.run(), 'refilled');
    assert.strictEqual(await recovery.run(), 'refilled');
    assert.strictEqual(
      await recovery.run(),
      'restarted',
      'the browser answers, but refills have not made a page',
    );
    assert.deepEqual(calls, { probes: 3, refills: 2, restarts: 1 });
    assert.strictEqual(
      await recovery.run(),
      'refilled',
      'a restarted browser gets refills again before another restart',
    );
  });

  test('a refill that is still running does not count toward a restart', async function (assert) {
    let started = false;
    let { hooks, calls } = makeHooks({ refill: () => started });
    let recovery = new PageCreationRecovery(hooks, {
      refillsBeforeRestart: 1,
    });
    assert.strictEqual(await recovery.run(), 'refill-running');
    assert.strictEqual(await recovery.run(), 'refill-running');
    started = true;
    assert.strictEqual(await recovery.run(), 'refilled');
    assert.strictEqual(await recovery.run(), 'restarted');
    assert.deepEqual(calls, { probes: 4, refills: 3, restarts: 1 });
  });

  test('page creation working again starts the refill count over', async function (assert) {
    let failing = true;
    let { hooks, calls } = makeHooks({
      failingSince: () => (failing ? 1 : undefined),
    });
    let recovery = new PageCreationRecovery(hooks, {
      refillsBeforeRestart: 1,
    });
    assert.strictEqual(await recovery.run(), 'refilled');
    failing = false;
    assert.strictEqual(await recovery.run(), 'not-failing');
    failing = true;
    assert.strictEqual(
      await recovery.run(),
      'refilled',
      'a new failure gets its own refills',
    );
    assert.deepEqual(calls, { probes: 2, refills: 2, restarts: 0 });
  });

  test('a new failure gets its own refills without a run between that saw none', async function (assert) {
    let since = 1;
    let { hooks, calls } = makeHooks({ failingSince: () => since });
    let recovery = new PageCreationRecovery(hooks, {
      refillsBeforeRestart: 1,
    });
    assert.strictEqual(await recovery.run(), 'refilled');
    // The pool recovered and failed again between heartbeats, so no run saw
    // it making pages.
    since = 2;
    assert.strictEqual(
      await recovery.run(),
      'refilled',
      'the earlier failure’s refills do not carry over',
    );
    assert.strictEqual(await recovery.run(), 'restarted');
    assert.deepEqual(calls, { probes: 3, refills: 2, restarts: 1 });
  });

  test('a failed restart does not leave recovery stuck', async function (assert) {
    let attempts = 0;
    let { hooks } = makeHooks({
      browserAnswers: async () => false,
      restart: async () => {
        attempts++;
        if (attempts === 1) {
          throw new Error('launch failed');
        }
      },
    });
    let recovery = new PageCreationRecovery(hooks);
    await assert.rejects(recovery.run(), /launch failed/);
    assert.strictEqual(await recovery.run(), 'restarted');
  });
});

import { settled } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { task } from 'ember-concurrency';
import { module, test } from 'qunit';

import type ActionFailuresService from '@cardstack/host/services/action-failures';
import type ClientTelemetryService from '@cardstack/host/services/client-telemetry';
import type { ClientErrorEvent } from '@cardstack/host/services/client-telemetry';

import { setupRenderingTest } from '../../helpers/setup';

module('Integration | Service | action-failures', function (hooks) {
  setupRenderingTest(hooks);

  let actionFailures: ActionFailuresService;
  let telemetry: ClientTelemetryService;

  hooks.beforeEach(function () {
    actionFailures = getService('action-failures');
    telemetry = getService('client-telemetry');
    telemetry.enableForTest();
    telemetry.drainBufferForTest();
  });

  hooks.afterEach(function () {
    telemetry.teardown();
  });

  // Runs the action the way a menu does: called, never awaited.
  async function choose(action: () => unknown) {
    let [item] = actionFailures.menuItems([{ label: 'Delete', action }], {
      subject: 'Private Card Title',
    });
    item.action();
    await settled();
    // A rejection is handled a few microtasks after the action returns.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function reported() {
    return telemetry
      .drainBufferForTest()
      .filter((e): e is ClientErrorEvent => e.event_type === 'client-error');
  }

  for (let [how, action] of [
    [
      'throws',
      () => {
        throw new TypeError('the server said no');
      },
    ],
    [
      'rejects',
      async () => {
        throw new TypeError('the server said no');
      },
    ],
  ] as [string, () => unknown][]) {
    test(`an action that ${how} shows a toast and is reported once`, async function (assert) {
      await choose(action);

      assert.deepEqual(
        actionFailures.toasts.items.map((toast) => toast.title),
        ['Delete failed for Private Card Title'],
      );
      let events = reported();
      assert.deepEqual(
        events.map((e) => [e.kind, e.message, e.dedup_count]),
        [['caught', 'TypeError: the server said no', 1]],
      );
      assert.false(
        JSON.stringify(events).includes('Private Card Title'),
        "the card's title stays out of the event",
      );
    });
  }

  test('a canceled task shows no toast and is not reported', async function (assert) {
    class Saver {
      save = task(async () => {
        await new Promise(() => {});
      });
    }
    let saver = new Saver();
    await choose(() => {
      let running = saver.save.perform();
      saver.save.cancelAll();
      return running;
    });

    assert.strictEqual(actionFailures.toasts.items.length, 0);
    assert.deepEqual(reported(), []);
  });

  test('an error telemetry cannot read still shows its toast', async function (assert) {
    let unreadable = new Error();
    Object.defineProperty(unreadable, 'message', {
      get() {
        throw new Error('unreadable');
      },
    });
    await choose(() => {
      throw unreadable;
    });

    assert.strictEqual(actionFailures.toasts.items.length, 1);
    assert.deepEqual(reported(), []);
  });
});

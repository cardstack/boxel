import { module, test } from 'qunit';

import { RUN_CHANNEL_GLOBAL } from '@cardstack/runtime-common/command-request-storage';

import {
  armRunFinish,
  reportRunFinished,
  takeDeliveredRunRequest,
} from '@cardstack/host/lib/run-channel';

interface RunChannel {
  deliver(requestId: string, nonce: string, request: unknown): void;
  finished(nonce: string): boolean;
}

// The prerender server's way into a run's tab, which page code in the tab
// can't use: the host offers it as it boots, a run's request goes in through
// it, and whether the run's script finished comes out through it.
module('Unit | run channel', function () {
  function channel(): RunChannel {
    return (globalThis as unknown as Record<string, RunChannel>)[
      RUN_CHANNEL_GLOBAL
    ];
  }

  test('the host offers the channel as it boots, and nothing can change it', function (assert) {
    let offered = channel();
    assert.ok(offered, 'the channel is offered');
    assert.false(
      Object.keys(globalThis).includes(RUN_CHANNEL_GLOBAL),
      "the global isn't enumerable",
    );
    assert.true(Object.isFrozen(offered), 'the channel is frozen');
    assert.strictEqual(
      Object.getPrototypeOf(offered),
      null,
      'and inherits nothing a page could change',
    );
  });

  test('a delivered request is taken once, by its request id', function (assert) {
    let request = { command: 'run', input: { json: {} }, nonce: '7' };
    channel().deliver('delivered-request', '7', request);

    assert.strictEqual(takeDeliveredRunRequest('another-request'), undefined);
    assert.deepEqual(takeDeliveredRunRequest('delivered-request'), {
      nonce: '7',
      request,
    });
    assert.strictEqual(
      takeDeliveredRunRequest('delivered-request'),
      undefined,
      'a request is taken only once',
    );
  });

  test("only the armed tool's report says its run finished, and the answer is read once", function (assert) {
    let armed = {};
    let unarmed = {};
    armRunFinish(armed, '11');

    reportRunFinished(unarmed);
    assert.false(
      channel().finished('11'),
      "a tool the route didn't arm reports nothing",
    );

    reportRunFinished(armed);
    assert.false(channel().finished('12'), 'another run did not finish');
    assert.true(channel().finished('11'), 'the armed run finished');
    assert.false(channel().finished('11'), 'the report is read once');

    reportRunFinished(armed);
    assert.false(
      channel().finished('11'),
      'a tool reports its run finished once',
    );
  });
});

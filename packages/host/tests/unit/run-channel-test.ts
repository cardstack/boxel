import { module, test } from 'qunit';

import { RUN_CHANNEL_GLOBAL } from '@cardstack/runtime-common/command-request-storage';

import {
  armRunEnd,
  reportRunEnd,
  takeDeliveredRunRequest,
} from '@cardstack/host/lib/run-channel';

interface RunChannel {
  deliver(requestId: string, nonce: string, request: unknown): void;
  ended(requestId: string): 'complete' | 'waiting' | null;
}

// The prerender server's way into a run's tab, which page code in the tab
// can't use: the host offers it as it boots, a run's request goes in through
// it, and how the run's script ended comes out through it.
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

  test("only the armed tool's report says how its run ended, and the answer is read once", function (assert) {
    let armed = {};
    let unarmed = {};
    channel().deliver('run-a', '11', {});
    armRunEnd(armed, 'run-a');

    reportRunEnd(unarmed, 'complete');
    assert.strictEqual(
      channel().ended('run-a'),
      null,
      "a tool the route didn't arm reports nothing",
    );

    reportRunEnd(armed, 'waiting');
    assert.strictEqual(
      channel().ended('run-b'),
      null,
      'another run ended no way',
    );
    assert.strictEqual(
      channel().ended('run-a'),
      'waiting',
      'the armed run ended waiting',
    );
    assert.strictEqual(
      channel().ended('run-a'),
      null,
      'the report is read once',
    );

    reportRunEnd(armed, 'complete');
    assert.strictEqual(
      channel().ended('run-a'),
      null,
      'a tool reports how its run ended once',
    );
  });

  test('a delivery drops what an earlier run in the tab left', function (assert) {
    let earlier = {};
    channel().deliver('earlier-run', '21', { command: 'earlier' });
    armRunEnd(earlier, 'earlier-run');
    reportRunEnd(earlier, 'complete');
    channel().deliver('untaken-run', '22', { command: 'untaken' });

    channel().deliver('next-run', '23', { command: 'next' });
    assert.strictEqual(
      channel().ended('earlier-run'),
      null,
      "an earlier run's unread report is gone",
    );
    assert.strictEqual(
      takeDeliveredRunRequest('untaken-run'),
      undefined,
      "an earlier run's untaken request is gone",
    );
    assert.deepEqual(takeDeliveredRunRequest('next-run'), {
      nonce: '23',
      request: { command: 'next' },
    });
  });
});

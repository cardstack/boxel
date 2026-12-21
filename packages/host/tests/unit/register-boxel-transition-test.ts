import { destroy } from '@ember/destroyable';
import type RouterService from '@ember/routing/router-service';
import { settled } from '@ember/test-helpers';

import { module, test } from 'qunit';

import { registerBoxelTransitionTo } from '@cardstack/host/utils/register-boxel-transition';

function routerRecording(transitions: unknown[][]) {
  return {
    transitionTo(...args: unknown[]) {
      transitions.push(args);
    },
  } as unknown as RouterService;
}

module('Unit | register-boxel-transition', function (hooks) {
  let saved: unknown;

  hooks.beforeEach(function () {
    saved = (globalThis as any).boxelTransitionTo;
  });

  hooks.afterEach(function () {
    (globalThis as any).boxelTransitionTo = saved;
  });

  test('an owner entered many times installs one helper, which its destruction removes', async function (assert) {
    let transitions: unknown[][] = [];
    let owner = {};
    let otherOwner = {};

    registerBoxelTransitionTo(routerRecording(transitions), owner);
    let first = (globalThis as any).boxelTransitionTo;
    registerBoxelTransitionTo(routerRecording([]), otherOwner);
    registerBoxelTransitionTo(routerRecording(transitions), owner);

    assert.strictEqual(
      (globalThis as any).boxelTransitionTo,
      first,
      're-entering reinstalls the same helper',
    );
    (globalThis as any).boxelTransitionTo('standby');
    assert.deepEqual(transitions, [['standby']], 'it drives the router');

    destroy(owner);
    await settled();
    assert.strictEqual(
      (globalThis as any).boxelTransitionTo,
      undefined,
      "the owner's destruction removes its helper",
    );
    destroy(otherOwner);
    await settled();
  });
});

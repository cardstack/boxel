import { click, settled, waitFor } from '@ember/test-helpers';

import { module, test } from 'qunit';

import type { NotificationThread } from '@cardstack/runtime-common/notifications';

import {
  realmConfigCardJSON,
  setupAcceptanceTestRealm,
  setupLocalIndexing,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  testRealmURL,
  visitOperatorMode,
  withCachedRealmSetup,
} from '../helpers';
import { setupFeatureFlag } from '../helpers/feature-flags';
import { setupMockMatrix } from '../helpers/mock-matrix';
import {
  registerRealmServerRoute,
  unregisterRealmServerRoute,
} from '../helpers/realm-server-mock/routes';
import { setupApplicationTest } from '../helpers/setup';

const URGENT: NotificationThread = {
  id: 'key',
  threadKey: 'key',
  priority: 'urgent',
  createdAt: Date.now(),
  readSeq: 0,
  source: 'Team writing key',
  title: 'Team writing key is over budget',
  detail: '20 of 20 calls used today. Calls are paused.',
  kind: 'key-notice',
  status: 'needs-attention',
  level: 'urgent',
  targetCard: null,
  action: null,
  expiresAt: null,
  data: {},
  lastSeq: 1,
  unread: true,
  snoozedUntil: null,
  lastEventAt: Date.now(),
  resolvedAt: null,
  resolution: null,
  canUndo: false,
  rev: 1,
};

const PANEL = '[data-test-notification-panel]';

module('Acceptance | notification panel layout', function (hooks) {
  setupFeatureFlag(hooks, 'notificationBell');
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    directRooms: ['test-auth-realm-server-session-room'],
  });

  hooks.beforeEach(async function () {
    registerRealmServerRoute({
      path: '/_live/notifications',
      handler: async () =>
        new Response(JSON.stringify({ threads: [URGENT] }), {
          headers: { 'content-type': 'application/json' },
        }),
    });
    registerRealmServerRoute({
      path: '/_live/notifications/_events',
      handler: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('event: ready\ndata: {}\n\n'),
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    await withCachedRealmSetup(async () =>
      setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'realm.json': realmConfigCardJSON({ name: 'Research Notes' }),
        },
      }),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}realm`, format: 'isolated' }]],
    });
    await waitFor('[data-test-close-button]');
  });
  hooks.afterEach(function () {
    unregisterRealmServerRoute('/_live/notifications');
    unregisterRealmServerRoute('/_live/notifications/_events');
  });

  function box(selector: string) {
    return document.querySelector(selector)!.getBoundingClientRect();
  }

  function overlap(a: DOMRect, b: DOMRect) {
    return (
      a.left < b.right &&
      b.left < a.right &&
      a.top < b.bottom &&
      b.top < a.bottom
    );
  }

  // Sets the app's width, and lets it hear of it as it does of the window's.
  async function widen(width: number) {
    let layout = document.querySelector<HTMLElement>(
      '[data-test-submode-layout]',
    )!;
    layout.style.width = `${width}px`;
    window.dispatchEvent(new Event('resize'));
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await settled();
  }

  test('with room for both, the card stands beside the panel', async function (assert) {
    await widen(1280);
    let before = box('[data-stack-card]').width;
    await click('[data-test-notification-bell]');
    assert.false(
      overlap(box(PANEL), box('[data-stack-card]')),
      'the panel covers none of the card',
    );

    await click('[data-test-notification-bell]');
    assert.strictEqual(
      Math.round(box('[data-stack-card]').width),
      Math.round(before),
      'closing it gives the card its width back',
    );
  });

  test('without room for both, the panel leaves the card’s buttons in reach', async function (assert) {
    await widen(800);
    await click('[data-test-notification-bell]');
    assert.true(overlap(box(PANEL), box('[data-stack-card]')));
    let { left, top, width, height } = box('[data-test-close-button]');
    let hit = document.elementFromPoint(left + width / 2, top + height / 4);
    assert.ok(
      hit?.closest('[data-test-close-button]'),
      'the upper half of the button is the button',
    );
  });

  test('a click on the card closes the panel beside it', async function (assert) {
    await widen(1280);
    await click('[data-test-notification-bell]');
    await click('[data-stack-card]');
    assert.dom(PANEL).doesNotExist();
  });
});

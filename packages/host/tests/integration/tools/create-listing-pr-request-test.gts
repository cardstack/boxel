import { getOwner } from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';

import {
  CardDef,
  contains,
  field,
  linksToMany,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { isBotTriggerEvent } from '@cardstack/runtime-common';

import type MatrixService from '@cardstack/host/services/matrix-service';
import RealmService from '@cardstack/host/services/realm';
import CreateListingPRRequestTool from '@cardstack/host/tools/bot-requests/create-listing-pr-request';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmInfo,
  testRealmURL,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

const testRealm2URL = 'http://test-realm/test2/';
const testRealm3URL = 'http://test-realm/test3/';
const testRealm4URL = 'http://test-realm/test4/';

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }
}

module('Integration | tools | create-listing-pr-request', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL, testRealm2URL, testRealm3URL, testRealm4URL],
    autostart: true,
  });

  let { createAndJoinRoom, getRoomEvents } = mockMatrixUtils;

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
  });

  hooks.beforeEach(async function () {
    class Listing extends CardDef {
      @field name = contains(StringField);
      @field specs = linksToMany(CardDef);
      @field examples = linksToMany(CardDef);
    }

    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'listing.gts': { Listing },
        'Listing/test-listing.json': new Listing({ name: 'Some Listing' }),
        'Listing/linked-listing.json': {
          data: {
            type: 'card',
            attributes: { name: 'Linked Listing' },
            relationships: {
              'specs.0': { links: { self: `${testRealm2URL}Thing/one` } },
              'examples.0': { links: { self: `${testRealm3URL}Thing/two` } },
              'examples.1': {
                links: { self: `${testRealm4URL}Thing/three` },
              },
            },
            meta: { adoptsFrom: { module: '../listing', name: 'Listing' } },
          },
        },
      },
    });
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm2URL,
      // A private realm the submitter can read.
      permissions: { '@testuser:localhost': ['read', 'write'] },
      contents: {
        'Thing/one.json': {
          data: {
            type: 'card',
            attributes: {},
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        },
      },
    });
    // A public realm: the walk names it too, since the collect command
    // strips its URL from the files' paths.
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm3URL,
      contents: {
        'Thing/two.json': {
          data: {
            type: 'card',
            attributes: {},
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        },
      },
    });
    // A private realm the submitter can't read: the walk reads nothing
    // there, and names no realm for it.
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm4URL,
      permissions: {
        '@someone-else:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'Thing/three.json': {
          data: {
            type: 'card',
            attributes: {},
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        },
      },
    });
  });

  test('names the other realms a listing links into in the trigger input, public or not, and none the submitter cannot read', async function (assert) {
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    let toolService = getService('tool-service');

    let command = new CreateListingPRRequestTool(toolService.toolContext);
    await command.execute({
      realm: testRealmURL,
      listingId: `${testRealmURL}Listing/linked-listing`,
    });

    let triggers = mockMatrixUtils
      .getRoomIds()
      .flatMap((roomId) => getRoomEvents(roomId))
      .filter(
        (event) =>
          isBotTriggerEvent(event) &&
          event.content.type === 'pr-listing-create',
      );
    assert.strictEqual(triggers.length, 1, 'one trigger is sent');
    let trigger = triggers[0]!;
    assert.ok(isBotTriggerEvent(trigger));
    assert.deepEqual(
      (trigger.content.input as Record<string, unknown>).realms,
      [testRealm2URL, testRealm3URL],
      "the trigger names the realms of the listing's spec and readable example, and neither the listing's own nor the realm the submitter can't read",
    );
  });

  test('sends listingName in pr-listing-create trigger input', async function (assert) {
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    let toolService = getService('tool-service');
    let matrixService = getService('matrix-service') as MatrixService;

    let command = new CreateListingPRRequestTool(toolService.toolContext);
    await command.execute({
      realm: testRealmURL,
      listingId: `${testRealmURL}Listing/test-listing`,
    });

    let eventsByRoom = mockMatrixUtils
      .getRoomIds()
      .flatMap((roomId) =>
        getRoomEvents(roomId).map((event) => ({ roomId, event })),
      )
      .filter(
        ({ event }) =>
          isBotTriggerEvent(event) &&
          event.content.type === 'pr-listing-create',
      );
    assert.strictEqual(
      eventsByRoom.length,
      1,
      'exactly one pr-listing-create event is emitted',
    );

    let { roomId: eventRoomId, event } = eventsByRoom[0]!;
    assert.ok(isBotTriggerEvent(event));
    assert.strictEqual(event.content.type, 'pr-listing-create');
    assert.strictEqual(event.content.realm, testRealmURL);
    assert.strictEqual(event.content.userId, '@testuser:localhost');
    assert.deepEqual(event.content.input, {
      roomId: eventRoomId,
      realm: testRealmURL,
      listingId: `${testRealmURL}Listing/test-listing`,
      listingName: 'Some Listing',
      submittedBy: '@testuser:localhost',
    });

    let membershipEvent = mockMatrixUtils.getRoomState(
      eventRoomId,
      'm.room.member',
      matrixService.submissionBotUserId,
    );
    assert.strictEqual(
      membershipEvent.membership,
      'invite',
      'submission bot is invited to the room',
    );
  });

  test('emits pr-listing-create event without opening current room when roomId is omitted', async function (assert) {
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'current-room',
    });
    let toolService = getService('tool-service');
    let matrixService = getService('matrix-service') as MatrixService;
    let previousCurrentRoomId = matrixService.currentRoomId;

    let command = new CreateListingPRRequestTool(toolService.toolContext);
    await command.execute({
      realm: testRealmURL,
      listingId: `${testRealmURL}Listing/test-listing`,
    });

    let eventsByRoom = mockMatrixUtils
      .getRoomIds()
      .flatMap((roomId) =>
        getRoomEvents(roomId).map((event) => ({ roomId, event })),
      )
      .filter(
        ({ event }) =>
          isBotTriggerEvent(event) &&
          event.content.type === 'pr-listing-create',
      );
    assert.strictEqual(
      eventsByRoom.length,
      1,
      'exactly one pr-listing-create event is emitted',
    );

    let { roomId: eventRoomId, event } = eventsByRoom[0]!;
    assert.strictEqual(
      matrixService.currentRoomId,
      previousCurrentRoomId,
      'current room does not switch to the created room',
    );
    assert.notStrictEqual(
      matrixService.currentRoomId,
      eventRoomId,
      'created request room is not opened in the current mode',
    );

    assert.ok(isBotTriggerEvent(event));
    assert.strictEqual(event.content.type, 'pr-listing-create');
    assert.strictEqual(event.content.realm, testRealmURL);
    assert.strictEqual(event.content.userId, '@testuser:localhost');
    assert.deepEqual(event.content.input, {
      roomId: eventRoomId,
      realm: testRealmURL,
      listingId: `${testRealmURL}Listing/test-listing`,
      listingName: 'Some Listing',
      submittedBy: '@testuser:localhost',
    });

    let membershipEvent = mockMatrixUtils.getRoomState(
      eventRoomId,
      'm.room.member',
      matrixService.submissionBotUserId,
    );
    assert.strictEqual(
      membershipEvent.membership,
      'invite',
      'submission bot is invited to the created room',
    );
  });
});

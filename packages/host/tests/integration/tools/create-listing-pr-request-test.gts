import { getOwner } from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';

import {
  CardDef,
  contains,
  field,
  linksToMany,
} from '@cardstack/base/card-api';
import CodeRefField from '@cardstack/base/code-ref';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { isBotTriggerEvent, type Loader } from '@cardstack/runtime-common';

import type MatrixService from '@cardstack/host/services/matrix-service';
import type NetworkService from '@cardstack/host/services/network';
import RealmService from '@cardstack/host/services/realm';
import CreateListingPRRequestTool from '@cardstack/host/tools/bot-requests/create-listing-pr-request';
import { realmsASubmissionReads } from '@cardstack/host/utils/submission-realms';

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
const testRealm5URL = 'http://test-realm/test5/';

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
    activeRealms: [
      testRealmURL,
      testRealm2URL,
      testRealm3URL,
      testRealm4URL,
      testRealm5URL,
    ],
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
    class SpecLike extends CardDef {
      @field ref = contains(CodeRefField);
    }

    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'listing.gts': { Listing },
        'Listing/test-listing.json': new Listing({ name: 'Some Listing' }),
        'Listing/spec-listing.json': {
          data: {
            type: 'card',
            attributes: { name: 'Spec Listing' },
            relationships: {
              'specs.0': { links: { self: `${testRealm2URL}Spec/widget` } },
            },
            meta: { adoptsFrom: { module: '../listing', name: 'Listing' } },
          },
        },
        'Listing/example-listing.json': {
          data: {
            type: 'card',
            attributes: { name: 'Example Listing' },
            relationships: {
              'examples.0': { links: { self: `${testRealm2URL}Gadget/one` } },
            },
            meta: { adoptsFrom: { module: '../listing', name: 'Listing' } },
          },
        },
        'Listing/linked-listing.json': {
          data: {
            type: 'card',
            attributes: { name: 'Linked Listing' },
            relationships: {
              'specs.0': { links: { self: `${testRealm2URL}Thing/one` } },
              'specs.1': { links: { self: `${testRealm3URL}Spec/private` } },
              'examples.0': { links: { self: `${testRealm3URL}Thing/two` } },
              'examples.1': {
                links: { self: `${testRealm5URL}Thing/three` },
              },
            },
            meta: { adoptsFrom: { module: '../listing', name: 'Listing' } },
          },
        },
      },
    });
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm4URL,
      // A private realm the submitter can read, which only modules import.
      permissions: { '@testuser:localhost': ['read', 'write'] },
      contents: {
        'helper.ts': `export const widgetName = 'Widget';`,
      },
    });
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm2URL,
      // A private realm the submitter can read.
      permissions: { '@testuser:localhost': ['read', 'write'] },
      contents: {
        'spec-like.gts': { SpecLike },
        // A module only the spec points at, which imports a module from a
        // private realm no card adopts from.
        'widget.gts': `
          import { CardDef } from '@cardstack/base/card-api';
          import { widgetName } from '${testRealm4URL}helper';
          export class Widget extends CardDef {
            static displayName = widgetName;
          }
        `,
        // A module a card adopts from, which imports from the same private
        // realm.
        'gadget.gts': `
          import { CardDef } from '@cardstack/base/card-api';
          import { widgetName } from '${testRealm4URL}helper';
          export class Gadget extends CardDef {
            static displayName = widgetName;
          }
        `,
        'Gadget/one.json': {
          data: {
            type: 'card',
            attributes: {},
            meta: { adoptsFrom: { module: '../gadget', name: 'Gadget' } },
          },
        },
        'Spec/widget.json': {
          data: {
            type: 'card',
            attributes: { ref: { module: '../widget', name: 'Widget' } },
            meta: { adoptsFrom: { module: '../spec-like', name: 'SpecLike' } },
          },
        },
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
        'spec-like.gts': { SpecLike },
        // A readable spec that points at a module in the realm the submitter
        // can't read.
        'Spec/private.json': {
          data: {
            type: 'card',
            attributes: {
              ref: { module: `${testRealm5URL}gizmo`, name: 'Gizmo' },
            },
            meta: { adoptsFrom: { module: '../spec-like', name: 'SpecLike' } },
          },
        },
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
    // there, and names no realm for it. The realm judges the host's requests
    // by its permissions, so it refuses the submitter as a deployed realm
    // would.
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm5URL,
      enforcePermissions: true,
      permissions: {
        '@someone-else:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'gizmo.gts': `
          import { CardDef } from '@cardstack/base/card-api';
          export class Gizmo extends CardDef {}
        `,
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

  test("names the realm of a module that a listing's spec's module imports", async function (assert) {
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    let toolService = getService('tool-service');
    // The modules the tab's loader walks. A spec's indexing doesn't load the
    // module the spec points at, so the loader walks that module itself.
    let loader = getService('loader-service').loader;
    let getConsumedModules = loader.getConsumedModules;
    let walked: string[] = [];
    loader.getConsumedModules = async function (this: Loader, id: string) {
      walked.push(id);
      return await getConsumedModules.call(this, id);
    };

    let command = new CreateListingPRRequestTool(toolService.toolContext);
    try {
      await command.execute({
        realm: testRealmURL,
        listingId: `${testRealmURL}Listing/spec-listing`,
      });
    } finally {
      loader.getConsumedModules = getConsumedModules;
    }
    assert.true(
      walked.some((id) => /\/test2\/widget(\.gts)?$/.test(id)),
      "the loader walks the spec's module",
    );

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
      [testRealm2URL, testRealm4URL],
      "the trigger names the spec's realm and the private realm its module imports from",
    );
  });

  test("reads the realms a card's modules import from the card's index entry", async function (assert) {
    // A loader that walks nothing, so every realm past the card's own comes
    // from the index's answer.
    let loader = {
      getConsumedModules: async () => {
        throw new Error('the loader walks no module here');
      },
    } as unknown as Loader;
    let realms = await realmsASubmissionReads(
      `${testRealmURL}Listing/example-listing`,
      {
        network: getService('network'),
        realm: getService('realm'),
        loader,
      },
    );
    assert.deepEqual(
      realms,
      [testRealm2URL, testRealm4URL],
      "the example's realm and the private realm its adopted module imports from are named",
    );
  });

  test("walks a card's modules with the loader when its realm doesn't answer for its dependencies", async function (assert) {
    // A network whose `_dependencies` requests all fail, so every realm past
    // the card's own comes from the loader's walk.
    let network = getService('network');
    let refusing = new Proxy(network, {
      get(target, prop) {
        if (prop === 'authedFetch') {
          return (input: RequestInfo | URL, init?: RequestInit) => {
            let url = input instanceof Request ? input.url : String(input);
            if (new URL(url).pathname.endsWith('/_dependencies')) {
              return Promise.resolve(new Response(null, { status: 500 }));
            }
            return target.authedFetch(input, init);
          };
        }
        return Reflect.get(target, prop, target);
      },
    }) as NetworkService;
    let realms = await realmsASubmissionReads(
      `${testRealmURL}Listing/example-listing`,
      {
        network: refusing,
        realm: getService('realm'),
        loader: getService('loader-service').loader,
      },
    );
    assert.deepEqual(
      realms,
      [testRealm2URL, testRealm4URL],
      "the example's realm and the private realm its adopted module imports from are named",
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

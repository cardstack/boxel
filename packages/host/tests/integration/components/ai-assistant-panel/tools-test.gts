import { waitFor, waitUntil, click, fillIn, find } from '@ember/test-helpers';
import { settled } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import {
  CardDef,
  Component,
  FieldDef,
  contains,
  linksTo,
  linksToMany,
  field,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';

import { module, skip, test } from 'qunit';

import {
  buildToolFunctionNameFromResolvedRef,
  Deferred,
  isCardInstance,
  rri,
  skillCardRef,
} from '@cardstack/runtime-common';
import type { LooseSingleCardDocument } from '@cardstack/runtime-common';
import { STOPPED_TOOL_CALL_REASON } from '@cardstack/runtime-common/ai/stop';
import { AI_BOT_EXECUTOR } from '@cardstack/runtime-common/commands';
import type { Loader } from '@cardstack/runtime-common/loader';

import {
  APP_BOXEL_EXTERNAL_FIELDS_KEY,
  APP_BOXEL_TOOL_REQUESTS_KEY,
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_REL_TYPE,
  APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
  APP_BOXEL_CONTINUATION_OF_CONTENT_KEY,
  APP_BOXEL_HAS_CONTINUATION_CONTENT_KEY,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_RESPONSE_STREAM_EVENT_TYPE,
  APP_BOXEL_STOP_GENERATING_EVENT_TYPE,
} from '@cardstack/runtime-common/matrix-constants';

import OperatorMode from '@cardstack/host/components/operator-mode/container';
import { Submodes } from '@cardstack/host/components/submode-switcher';
import ENV from '@cardstack/host/config/environment';

import type { ToolCallEvent } from '@cardstack/host/services/client-telemetry';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';

import {
  withCachedRealmSetup,
  setupRealmCacheTeardown,
  addSkillToAiAssistant,
  delay,
  percySnapshot,
  testRealmURL,
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupOnSave,
  type TestContextWithSave,
  setupOperatorModeStateCleanup,
  realmConfigCardJSON,
} from '../../../helpers';
import { setupMockMatrix } from '../../../helpers/mock-matrix';
import { recordWrites } from '../../../helpers/record-writes';
import { renderComponent } from '../../../helpers/render-component';
import { setupRenderingTest } from '../../../helpers/setup';

// Each registered realm prefix, mapped to the URL its realm is served from.
function registeredRealmPrefixes() {
  let { virtualNetwork } = getService('network');
  return Object.fromEntries(
    virtualNetwork
      .knownRealms()
      .map((prefix) => [prefix, virtualNetwork.toURLHref(prefix)]),
  );
}

// A row of an open Pret UI menu, by its label.
function menuItem(label: string): HTMLElement | undefined {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[data-test-pretui-menu-panel] [role="menuitem"]',
    ),
  ].find((row) => row.textContent?.trim() === label);
}

module('Integration | ai-assistant-panel | tools', function (hooks) {
  const realmName = 'Operator Mode Workspace';
  const readOnlyRealmName = 'Read Only Workspace';
  const readOnlyRealmURL = 'http://test-realm/read-only/';
  // The card-search tool as the `Skill/boxel-environment` fixture below
  // declares it. A room's default skill carries no tools, so any test applying
  // this tool has to attach that skill first, and name the tool the way the
  // fixture spells it — the function name is a hash of `module#name`.
  const searchCardsToolName = buildToolFunctionNameFromResolvedRef({
    module: '@cardstack/boxel-host/commands/search-cards',
    name: 'SearchCardsByTypeAndTitleTool',
  });
  let loader: Loader;
  let operatorModeStateService: OperatorModeStateService;

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);

  hooks.beforeEach(function () {
    loader = getService('loader-service').loader;
  });

  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);
  setupOnSave(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL, readOnlyRealmURL],
    realmPermissions: {
      [testRealmURL]: ['read', 'write'],
      [readOnlyRealmURL]: ['read'],
    },
    autostart: true,
    now: (() => {
      // deterministic clock so that, for example, captures
      // have consistent content
      let clock = new Date(2024, 8, 19).getTime();
      return () => (clock += 10);
    })(),
  });

  let {
    createAndJoinRoom,
    simulateRemoteMessage,
    simulateToDeviceEvent,
    getRoomEvents,
  } = mockMatrixUtils;

  let noop = () => {};

  hooks.beforeEach(async function () {
    operatorModeStateService = getService('operator-mode-state-service');

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.name;
        },
      });
      static fitted = class Fitted extends Component<typeof this> {
        <template>
          <h3 data-test-pet={{@model.name}}>
            <@fields.name />
          </h3>
        </template>
      };
    }

    class Address extends FieldDef {
      static displayName = 'Address';
      @field city = contains(StringField);
      @field country = contains(StringField);
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <div data-test-address>
            <h3 data-test-city={{@model.city}}>
              <@fields.city />
            </h3>
            <h3 data-test-country={{@model.country}}>
              <@fields.country />
            </h3>
          </div>
        </template>
      };
    }

    class Person extends CardDef {
      static displayName = 'Person';
      @field firstName = contains(StringField);
      @field pet = linksTo(Pet);
      @field friends = linksToMany(Pet);
      @field firstLetterOfTheName = contains(StringField, {
        computeVia: function (this: Person) {
          return this.firstName[0];
        },
      });
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Person) {
          return this.firstName;
        },
      });
      @field address = contains(Address);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-person={{@model.firstName}}>
            <@fields.firstName />
          </h2>
          <p data-test-first-letter-of-the-name={{@model.firstLetterOfTheName}}>
            <@fields.firstLetterOfTheName />
          </p>
          Pet:
          <div class='pet-container'>
            <@fields.pet />
          </div>
          Friends:
          <@fields.friends />
          <div data-test-addresses>Address: <@fields.address /></div>
          <style scoped>
            .pet-container {
              height: 120px;
              padding: 10px;
            }
          </style>
        </template>
      };
    }

    let petMango = new Pet({ name: 'Mango' });
    let petJackie = new Pet({ name: 'Jackie' });

    // Both realms are the same for every test in this module, so the indexed
    // result is cached and restored rather than rebuilt.
    await withCachedRealmSetup(async () => {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'address.gts': { Address },
          'hello.txt': 'Hello, world!',
          'person.gts': { Person },
          'pet.gts': { Pet },
          'Pet/mango.json': petMango,
          'Pet/jackie.json': petJackie,
          'Person/fadhlan.json': new Person({
            firstName: 'Fadhlan',
            address: new Address({
              city: 'Bandung',
              country: 'Indonesia',
            }),
            pet: petMango,
          }),
          'Person/burcu.json': new Person({
            firstName: 'Burcu',
            friends: [petJackie, petMango],
          }),
          'Person/mickey.json': new Person({
            firstName: 'Mickey',
          }),
          'Person/justin.json': new Person({ firstName: 'Justin' }),
          'Person/ian.json': new Person({ firstName: 'Ian' }),
          'Person/matic.json': new Person({ firstName: 'Matic' }),
          'Person/buck.json': new Person({ firstName: 'Buck' }),
          'Person/hassan.json': new Person({ firstName: 'Hassan' }),
          'Skill/boxel-environment.json': {
            data: {
              attributes: {
                title: 'Boxel Environment',
                description: 'Test environment skill',
                instructions: 'Test skill card for environment commands',
                commands: [
                  {
                    codeRef: {
                      name: 'SearchCardsByTypeAndTitleTool',
                      module: '@cardstack/boxel-host/commands/search-cards',
                    },
                    requiresApproval: false,
                  },
                  {
                    codeRef: {
                      name: 'SearchCardsByQueryTool',
                      module: '@cardstack/boxel-host/commands/search-cards',
                    },
                    requiresApproval: false,
                  },
                  {
                    codeRef: {
                      name: 'default',
                      module:
                        '@cardstack/boxel-host/commands/read-file-for-ai-assistant',
                    },
                    requiresApproval: false,
                  },
                  {
                    codeRef: {
                      name: 'default',
                      module:
                        '@cardstack/boxel-host/commands/read-card-for-ai-assistant',
                    },
                    requiresApproval: false,
                  },
                ],
              },
              meta: {
                adoptsFrom: skillCardRef,
              },
            },
          },
          'realm.json': realmConfigCardJSON({ name: realmName }),
        },
      });

      await setupIntegrationTestRealm({
        mockMatrixUtils,
        realmURL: readOnlyRealmURL,
        contents: {
          'pet.gts': `
            import { contains, field, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Pet extends CardDef {
              static displayName = 'Pet';
              @field name = contains(StringField);
            }
          `,
          'person.gts': `
            import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            import { Pet } from "./pet";
            export class Person extends CardDef {
              static displayName = 'Person';
              @field firstName = contains(StringField);
              @field pet = linksTo(Pet);
            }
          `,
          'Person/ian.json': {
            data: {
              type: 'card',
              attributes: {
                firstName: 'Ian',
              },
              relationships: {
                pet: {
                  data: {
                    type: 'card',
                    id: `${readOnlyRealmURL}Pet/rose`,
                  },
                },
              },
              meta: {
                adoptsFrom: {
                  module: './person',
                  name: 'Person',
                },
              },
            },
          },
          'Pet/rose.json': {
            data: {
              type: 'card',
              attributes: {
                name: 'Rose',
              },
              meta: {
                adoptsFrom: {
                  module: './pet',
                  name: 'Pet',
                },
              },
            },
          },
          'realm.json': realmConfigCardJSON({ name: readOnlyRealmName }),
        },
      });
    });
  });

  function setCardInOperatorModeState(
    cardURL?: string,
    format: 'isolated' | 'edit' = 'isolated',
  ) {
    operatorModeStateService.restore({
      stacks: cardURL ? [[{ id: cardURL, format }]] : [[]],
    });
  }

  async function openAiAssistant(): Promise<string> {
    await waitFor('[data-test-open-ai-assistant]');
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-settled]');
    let roomId = document
      .querySelector('[data-test-room]')
      ?.getAttribute('data-test-room');
    if (!roomId) {
      throw new Error('Expected a room ID');
    }
    return roomId;
  }

  async function renderAiAssistantPanel(id?: string) {
    setCardInOperatorModeState(id);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let roomId = await openAiAssistant();
    return roomId;
  }

  // A tool's result card renders at the end of a long asynchronous chain that
  // `settled()` does not track end to end: the mock homeserver delivers each
  // event on a bare `setTimeout`, room processing is an ember-concurrency
  // task, the tool queue drains on a debounce, and the result card is
  // downloaded and loaded from the store after the result event lands. The
  // wait therefore needs a budget sized for that whole chain on a loaded CI
  // runner, not the 1s `waitFor` default. The elapsed time is always logged,
  // and a timeout logs where the chain stopped, so a slow run and a stalled
  // one read differently in CI output. Every wait for a tool's result goes
  // through here, whichever element of the result it waits for.
  const TOOL_RESULT_TIMEOUT_MS = 10_000;

  async function waitForToolResult(
    selector = '[data-test-tool-result-header]',
  ) {
    let startedAt = performance.now();
    try {
      await waitFor(selector, {
        timeout: TOOL_RESULT_TIMEOUT_MS,
      });
    } catch (e) {
      let applyButtons = [
        ...document.querySelectorAll('[data-test-tool-call-apply]'),
      ].map((el) => el.getAttribute('data-test-tool-call-apply'));
      console.error(
        `[tool-result-wait] no ${selector} after ${Math.round(
          performance.now() - startedAt,
        )}ms; messages=${
          document.querySelectorAll('[data-test-message-idx]').length
        }; applyStates=${JSON.stringify(applyButtons)} (a tool that reached "applied" points at the result card load; see any [tool-result-card] lines)`,
      );
      throw e;
    }
    console.log(
      `[tool-result-wait] ${selector} after ${Math.round(
        performance.now() - startedAt,
      )}ms`,
    );
  }

  test<TestContextWithSave>('it allows chat commands to change cards in the stack', async function (assert) {
    assert.expect(5);

    let roomId = await renderAiAssistantPanel(`${testRealmURL}Person/fadhlan`);

    await waitFor('[data-test-person]');
    assert
      .dom('[data-test-boxel-card-header-title]')
      .hasText('Person - Fadhlan');
    assert.dom('[data-test-person]').hasText('Fadhlan');

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'i am the body',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'change-cards-in-stack',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Dave' },
              },
            },
          }),
        },
      ],
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: 'patch1',
      },
    });

    await waitFor('[data-test-tool-call-apply]');
    this.onSave((_, json) => {
      if (typeof json === 'string') {
        throw new Error('expected JSON save data');
      }
      assert.strictEqual(json.data.attributes?.firstName, 'Dave');
    });
    let recorded = recordWrites();
    try {
      await click('[data-test-pretui-tool-gate-action="apply"]');
      await waitFor('[data-test-tool-call-card-idle]');
    } finally {
      recorded.stop();
    }
    assert.dom('[data-test-person]').hasText('Dave');
    let { channel, room, toolCall } = recorded.writeHeadersOf(
      `${testRealmURL}Person/fadhlan`,
    );
    assert.deepEqual(
      { channel, room, toolCall },
      {
        channel: 'ai-assistant',
        room: roomId,
        toolCall: 'change-cards-in-stack',
      },
      'the write carries the tool call it answers',
    );
  });

  test('when a command is being prepared, apply button is shown in preparing state', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    let initialEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
    });
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
          name: 'patchCardInstance',
        },
      ],
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: initialEventId,
      },
    });

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    // a call still arriving reads as a streaming row
    await waitFor(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
    );
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .exists();
  });

  test('it does not display the streaming indicator when ai bot sends a command', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'i am the body',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'fb8fef81-2142-4861-a902-d5614b0aea52',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Dave' },
              },
            },
          }),
        },
      ],
    });

    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-ai-avatar]')
      .doesNotHaveClass(
        'ai-avatar-animated',
        'ai bot patch message does not have a spinner',
      );
  });

  test('when command is done streaming, apply button is shown in ready state', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    let initialEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
    });
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first names',
      format: 'org.matrix.custom.html',
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
          name: 'patchCardInstance',
        },
      ],
      isStreamingFinished: false,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: initialEventId,
      },
    });

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    // a call still arriving reads as a streaming row
    await waitFor(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
    );
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .exists();

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first names',
      format: 'org.matrix.custom.html',
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
        {
          id: 'f2da5504-b92f-480a-986a-56ec606d240e',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/hassan`,
              patch: { attributes: { firstName: 'Ivana' } },
            },
          }),
        },
      ],
      isStreamingFinished: false,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: initialEventId,
      },
    });
    await settled();

    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    await waitFor(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
    );
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .exists({ count: 2 }, 'each call still arriving is a streaming row');

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first names',
      format: 'org.matrix.custom.html',
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
        {
          id: 'f2da5504-b92f-480a-986a-56ec606d240e',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/hassan`,
              patch: { attributes: { firstName: 'Ivana' } },
            },
          }),
        },
      ],
      isStreamingFinished: true,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: initialEventId,
      },
    });
    await settled();

    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .doesNotExist('every call has arrived');
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="ready"]')
      .exists({ count: 2 });
  });

  test('after command is executed, a command result event will be dispatched', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'result-event-dispatch',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
      ],
    });
    let commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE &&
        event.content['m.relates_to']?.key === 'applied',
    );
    assert.strictEqual(
      commandResultEvents.length,
      0,
      'command result event is not dispatched',
    );

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitFor('[data-test-tool-call-card-idle]');

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists();

    commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE &&
        event.content['m.relates_to']?.key === 'applied',
    );
    assert.strictEqual(
      commandResultEvents.length,
      1,
      'command result event is dispatched',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).context,
      {
        agentId: getService('matrix-service').agentId,
        submode: 'interact',
        debug: false,
        openCardIds: ['http://test-realm/test/Person/fadhlan'],
        realmPrefixes: registeredRealmPrefixes(),
        realmUrl: 'http://test-realm/test/',
        realmPermissions: {
          canRead: true,
          canWrite: true,
        },
      },
      'command result event contains the context',
    );
  });

  test('after search command is executed, a command result event is dispatched', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Changing first name to Evie',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'search-result-dispatch',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
      ],
    });
    let commandResultEvents = getRoomEvents(roomId).filter(
      (event) => event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
    );
    assert.strictEqual(
      commandResultEvents.length,
      0,
      'command result event is not dispatched',
    );
    await settled();
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitFor('[data-test-tool-call-card-idle]');

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists();

    commandResultEvents = getRoomEvents(roomId).filter(
      (event) => event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
    );
    assert.strictEqual(
      commandResultEvents.length,
      1,
      'command result event is dispatched',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).context,
      {
        agentId: getService('matrix-service').agentId,
        submode: 'interact',
        debug: false,
        openCardIds: ['http://test-realm/test/Person/fadhlan'],
        realmPrefixes: registeredRealmPrefixes(),
        realmUrl: 'http://test-realm/test/',
        realmPermissions: {
          canRead: true,
          canWrite: true,
        },
      },
      'command result event contains the context',
    );
  });

  test('it can search for card instances that is of the same card type as the card shared', async function (assert) {
    let id = `${testRealmURL}Pet/mango.json`;
    let roomId = await renderAiAssistantPanel(id);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'search1',
          name: searchCardsToolName,
          arguments: JSON.stringify({
            description: 'Searching for card',
            attributes: {
              type: {
                module: `${testRealmURL}pet`,
                name: 'Pet',
              },
            },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();
    assert
      .dom('[data-test-ai-message-content]')
      .containsText('Search for the following card');
    assert
      .dom('[data-test-ai-message-content] [data-test-pretui-tool-row-toggle]')
      .exists({ count: 1 });
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-result-header]')
      .containsText(
        'SearchCardsByTypeAndTitle',
        "the result's meta line names the call",
      );

    assert.dom('.result-list li').exists({ count: 2 });

    assert.dom('.result-list li:nth-child(1)').containsText('Jackie');
    assert.dom('.result-list li:nth-child(2)').containsText('Mango');
    assert.dom('[data-test-toggle-show-button]').doesNotExist();
  });

  test('records each step of a tool call, in the tab it was addressed to and in another', async function (assert) {
    let telemetry = getService('client-telemetry');
    let roomId = await renderAiAssistantPanel(`${testRealmURL}Pet/mango.json`);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);
    telemetry.enableForTest();
    try {
      telemetry.drainBufferForTest();
      let search = (id: string, agentId: string) =>
        simulateRemoteMessage(roomId, '@aibot:localhost', {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Search for the following card',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id,
              name: searchCardsToolName,
              arguments: JSON.stringify({
                description: 'Searching for a private pet',
                attributes: {
                  type: { module: `${testRealmURL}pet`, name: 'Pet' },
                },
              }),
            },
          ],
          data: { context: { agentId } },
        });
      let ourAgentId = getService('matrix-service').agentId!;
      search('steps-elsewhere', 'another-tab-agent');
      search('steps-here', ourAgentId);
      await waitForToolResult();

      let events = telemetry
        .drainBufferForTest()
        .filter((e) => e.event_type === 'tool-call') as ToolCallEvent[];
      // Waits depend on timing; the steps around them don't.
      let stepsOf = (id: string) =>
        events
          .filter((e) => e.tool_call_id === id && !e.step.includes('waiting'))
          .map((e) => [e.step, e.reason ?? e.status, e.call_agent_id]);
      assert.deepEqual(stepsOf('steps-here'), [
        ['received', null, null],
        ['validating', null, ourAgentId],
        ['started', null, ourAgentId],
        ['answered', 'applied', ourAgentId],
      ]);
      assert.deepEqual(
        stepsOf('steps-elsewhere'),
        [
          ['received', null, null],
          ['skipped', 'another-tab', 'another-tab-agent'],
        ],
        'a call addressed to another tab records which tab it was for',
      );
      assert.true(
        events.every(
          (e) => e.room_id === roomId && e.tool_name === searchCardsToolName,
        ),
      );
      assert.false(
        JSON.stringify(events).includes('private pet'),
        "a call's arguments are never recorded",
      );
    } finally {
      telemetry.teardown();
    }
  });

  test('it can search for card instances based upon title of card', async function (assert) {
    let id = `${testRealmURL}Pet/mango.json`;
    let roomId = await renderAiAssistantPanel(id);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'search1',
          name: searchCardsToolName,
          arguments: JSON.stringify({
            description: 'Searching for card',
            attributes: {
              cardTitle: 'Mango',
            },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();
    assert
      .dom('[data-test-ai-message-content]')
      .containsText('Search for the following card');
    assert
      .dom('[data-test-ai-message-content] [data-test-pretui-tool-row-toggle]')
      .exists({ count: 1 });
    assert
      .dom('[data-test-message-idx="0"] [data-test-boxel-tool-call-result]')
      .exists('the search results card shows in the row');

    assert.dom('.result-list li:nth-child(1)').containsText('Mango');
    assert.dom('[data-test-toggle-show-button]').doesNotExist();
  });

  test('toggle more search results', async function (assert) {
    let id = `${testRealmURL}Person/fadhlan.json`;
    let roomId = await renderAiAssistantPanel(id);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '721c8c78-d8c1-4cc1-a7e9-51d2d3143e4d',
          name: searchCardsToolName,
          arguments: JSON.stringify({
            description: 'Searching for card',
            attributes: {
              type: {
                module: `${testRealmURL}person`,
                name: 'Person',
              },
            },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();

    // The result card shows in the row; whatever surface it sits on, its
    // text reads against it.
    let resultCard = find(
      '[data-test-message-idx="0"] [data-test-boxel-tool-call-result]',
    )!;
    let cardStyle = window.getComputedStyle(resultCard);
    assert.notStrictEqual(
      cardStyle.color,
      cardStyle.backgroundColor,
      'result body text contrasts with its background',
    );

    assert.dom('.result-list li:nth-child(6)').doesNotExist();
    assert
      .dom('[data-test-toggle-show-button]')
      .containsText('Show 3 more results');
    await click('[data-test-toggle-show-button]');

    await waitFor('.result-list li', { count: 8 });
    assert.dom('[data-test-toggle-show-button]').containsText('See Less');
    assert.dom('.result-list li:nth-child(1)').containsText('Buck');
    assert.dom('.result-list li:nth-child(2)').containsText('Burcu');
    assert.dom('.result-list li:nth-child(3)').containsText('Fadhlan');
    assert.dom('.result-list li:nth-child(4)').containsText('Hassan');
    assert.dom('.result-list li:nth-child(5)').containsText('Ian');
    assert.dom('.result-list li:nth-child(6)').containsText('Justin');
    assert.dom('.result-list li:nth-child(7)').containsText('Matic');
    assert.dom('.result-list li:nth-child(8)').containsText('Mickey');
    await click('[data-test-toggle-show-button]');
    assert.dom('.result-list li:nth-child(1)').containsText('Buck');
    assert.dom('.result-list li:nth-child(2)').containsText('Burcu');
    assert.dom('.result-list li:nth-child(3)').containsText('Fadhlan');
    assert.dom('.result-list li:nth-child(4)').containsText('Hassan');
    assert.dom('.result-list li:nth-child(5)').containsText('Ian');
    assert.dom('.result-list li:nth-child(6)').doesNotExist();
  });

  test('it can copy search results card to workspace', async function (assert) {
    const id = `${testRealmURL}Person/fadhlan`;
    const roomId = await renderAiAssistantPanel(`${id}.json`);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);
    const toolArgs = {
      description: 'Search for Person cards',
      attributes: {
        type: {
          module: `${testRealmURL}person`,
          name: 'Person',
        },
      },
    };

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'fd4515fb-ed4d-4005-9782-4e844d7d4d9c',
          name: searchCardsToolName,
          arguments: JSON.stringify(toolArgs),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();
    assert.dom(`[data-test-stack-card="${id}"]`).exists();
    assert
      .dom('[data-test-message-idx="0"] [data-test-boxel-tool-call-result]')
      .exists('the search results card shows in the row');

    let resultListItem = '[data-test-result-list] > li';
    assert.dom(`${resultListItem}:nth-child(1)`).containsText('Buck');
    assert.dom(`${resultListItem}:nth-child(5)`).containsText('Ian');

    const rightStackItem =
      '[data-test-operator-mode-stack="1"] [data-test-stack-card-index="0"]';
    assert.dom(rightStackItem).doesNotExist();

    await click(
      '[data-test-tool-result-container] [data-test-more-options-button]',
    );
    await click(menuItem('Copy to Workspace')!);
    assert
      .dom(`${rightStackItem} [data-test-boxel-card-header-title]`)
      .hasText('Search Results - Search Results');

    const savedCardId = document
      .querySelector(rightStackItem)
      ?.getAttribute('data-stack-card');
    const savedCard = `[data-test-card="${savedCardId}"] [data-test-tool-result-isolated]`;
    assert.dom(`${savedCard} header`).hasText('Search Results 8 Results');
    assert
      .dom(`${savedCard} [data-test-search-result-field]`)
      .exists({ count: 2 });
    assert
      .dom(`${savedCard} [data-test-search-result-field='description']`)
      .hasText(
        `Description Query: { "type": { "module": "http://test-realm/test/person", "name": "Person" } }`,
      );

    resultListItem = `${savedCard} ${resultListItem}`;
    assert.dom(resultListItem).exists({ count: 8 });
    assert.dom(`${resultListItem}:nth-child(1)`).containsText('Buck');
    assert.dom(`${resultListItem}:nth-child(6)`).containsText('Justin');
    assert.dom(`${resultListItem}:nth-child(8)`).containsText('Mickey');
  });

  test('copy to workspace menu item is shown for writable realm', async function (assert) {
    const id = `${testRealmURL}Person/fadhlan`;
    const roomId = await renderAiAssistantPanel(`${id}.json`);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);
    const toolArgs = {
      description: 'Search for Person cards',
      attributes: {
        type: {
          module: `${testRealmURL}person`,
          name: 'Person',
        },
      },
    };

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '9a5b7422-87de-4a93-9f07-9b7c40b75b1e',
          name: searchCardsToolName,
          arguments: JSON.stringify(toolArgs),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();

    await click(
      '[data-test-tool-result-container] [data-test-more-options-button]',
    );
    assert.ok(menuItem('Copy to Workspace'), 'the menu offers the copy');
  });

  test('copy to workspace menu item is hidden for read-only realm', async function (assert) {
    const id = `${readOnlyRealmURL}Person/ian`;
    const roomId = await renderAiAssistantPanel(`${id}.json`);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);
    const toolArgs = {
      description: 'Search for Person cards',
      attributes: {
        type: {
          module: `${testRealmURL}person`,
          name: 'Person',
        },
      },
    };

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6c6e2d73-8e09-4b44-a0d9-688f36b73be8',
          name: searchCardsToolName,
          arguments: JSON.stringify(toolArgs),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();

    assert
      .dom('[data-test-tool-result-container] [data-test-more-options-button]')
      .doesNotExist();
    assert.notOk(menuItem('Copy to Workspace'), 'no copy is offered');
  });

  test('it can copy search results card to workspace (no cards in stack)', async function (assert) {
    const id = `${testRealmURL}Person/fadhlan`;
    const roomId = await renderAiAssistantPanel(`${id}.json`);
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);
    const toolArgs = {
      description: 'Search for Person cards',
      attributes: {
        type: {
          module: `${testRealmURL}person`,
          name: 'Person',
        },
      },
    };

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Search for the following card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'ffd1a3d0-0bd4-491a-a907-b96ec9d8902c',
          name: searchCardsToolName,
          arguments: JSON.stringify(toolArgs),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitForToolResult();
    assert.dom(`[data-test-stack-card="${id}"]`).exists();
    await click('[data-test-close-button]'); // close the last open card
    assert.dom(`[data-test-stack-card="${id}"]`).doesNotExist();
    assert.dom(`[data-test-stack-card="${testRealmURL}index"]`).exists();
    await click('[data-test-close-button]'); // close index card
    assert
      .dom('[data-test-message-idx="0"] [data-test-boxel-tool-call-result]')
      .exists('the search results card shows in the row');

    assert
      .dom('[data-test-message-idx="0"] [data-test-toggle-show-button]')
      .containsText('Show 3 more results');
    let resultListItem = '[data-test-result-list] > li';
    assert.dom(`${resultListItem}:nth-child(1)`).containsText('Buck');
    assert.dom(`${resultListItem}:nth-child(5)`).containsText('Ian');

    const stackItem =
      '[data-test-operator-mode-stack="0"] [data-test-stack-card-index="0"]';
    assert.dom(stackItem).doesNotExist();

    await click(
      '[data-test-tool-result-container] [data-test-more-options-button]',
    );
    await click(menuItem('Copy to Workspace')!);
    assert
      .dom(`${stackItem} [data-test-boxel-card-header-title]`)
      .hasText('Search Results - Search Results');

    const savedCardId = document
      .querySelector(stackItem)
      ?.getAttribute('data-stack-card');
    const savedCard = `[data-test-card="${savedCardId}"] [data-test-tool-result-isolated]`;
    assert.dom(`${savedCard} header`).hasText('Search Results 8 Results');
    assert
      .dom(`${savedCard} [data-test-search-result-field]`)
      .exists({ count: 2 });
    assert
      .dom(`${savedCard} [data-test-search-result-field='description']`)
      .hasText(
        `Description Query: { "type": { "module": "http://test-realm/test/person", "name": "Person" } }`,
      );

    resultListItem = `${savedCard} ${resultListItem}`;
    assert.dom(resultListItem).exists({ count: 8 });
    assert.dom(`${resultListItem}:nth-child(1)`).containsText('Buck');
    assert.dom(`${resultListItem}:nth-child(6)`).containsText('Justin');
    assert.dom(`${resultListItem}:nth-child(8)`).containsText('Mickey');
  });

  test('it maintains status of View Code panel as additional events stream in', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let room1Id = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });

    simulateRemoteMessage(room1Id, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'view-code-panel-status',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
      ],
    });

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    assert
      .dom('[data-test-ai-message-content] [data-test-pretui-code]')
      .doesNotExist('View Code panel should not yet be open');
    await click('[data-test-pretui-tool-row-toggle]');
    assert
      .dom('[data-test-ai-message-content] [data-test-pretui-code]')
      .exists('View Code panel should be open');

    await fillIn(
      '[data-test-message-field]',
      'Asking a question about what I saw in the proposed code...',
    );
    await click('[data-test-send-message-btn]');

    // previously, a new event would cause re-rendering and the open-ness of the View Code panel to be lost
    assert
      .dom('[data-test-ai-message-content] [data-test-pretui-code]')
      .exists('View Code panel should remain open');
    await percySnapshot(assert); // can preview code in ViewCode panel
  });

  test('"Hide Info" collapses the code area even after the message re-mounts while expanded', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'hide-info-height',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
      ],
    });

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');

    // Expand the code area.
    await click('[data-test-pretui-tool-row-toggle]');
    await waitFor('[data-test-pretui-code]');

    // Re-mount the tool-call message while its code area is open: close and
    // reopen the AI assistant panel. The expanded/collapsed flag lives in the
    // room resource and survives the remount, so the code area comes back open
    // and the height-stamping modifier installs with the editor present —
    // reproducing the condition under which "Hide Info" used to leave an empty
    // expanded-height block.
    await click('[data-test-close-ai-assistant]');
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-pretui-code]');
    await settled();

    // Collapse via "Hide Info".
    await click('[data-test-pretui-tool-row-toggle]');
    assert
      .dom('[data-test-pretui-code]')
      .doesNotExist('code editor is removed after Hide Info');

    let codeBlockSelector =
      '[data-test-tool-call-id="hide-info-height"] [data-test-tool-code-block]';
    assert.dom(codeBlockSelector).exists('tool code block element exists');
    let codeBlock = find(codeBlockSelector) as HTMLElement;
    assert.strictEqual(
      codeBlock.style.height,
      '',
      'no inline height is left behind so the block collapses to its header-only height',
    );
  });

  test('expanding a tall tool call does not leave an empty gap below the code', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });

    // A payload with enough lines that the rendered code exceeds the editor's
    // 250px max-height cap, so the editor scrolls internally rather than
    // growing to its full content height.
    let attributes = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`field${i}`, `value ${i}`]),
    );
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Applying a large patch',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'tall-tool-call',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes },
            },
          }),
        },
      ],
    });

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');

    await click('[data-test-pretui-tool-row-toggle]');
    await waitFor('[data-test-pretui-code]');
    await settled();

    // the code view itself: the row around it has its own padding and gaps
    let codeBlockSelector =
      '[data-test-tool-call-id="tall-tool-call"] [data-test-pretui-code]';
    assert.dom(codeBlockSelector).exists('tool code block element exists');
    let codeBlock = find(codeBlockSelector) as HTMLElement;

    // With no stamped inline height the section sizes to its content, so its
    // height should not exceed the sum of its rendered children. A stamp based
    // on Monaco's uncapped content height would make the section taller than
    // the capped editor, leaving an empty gap below the code.
    assert.strictEqual(
      codeBlock.style.height,
      '',
      'no inline height is stamped when the code is expanded',
    );
    let childrenHeight = [...codeBlock.children].reduce(
      (sum, child) => sum + (child as HTMLElement).offsetHeight,
      0,
    );
    assert.ok(
      codeBlock.offsetHeight <= childrenHeight + 4,
      `expanded code block height (${codeBlock.offsetHeight}px) should not exceed its rendered children (${childrenHeight}px)`,
    );
  });

  test('when command in a message with continuations is done streaming, apply button is shown in ready state', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    let initialEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
    });
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_HAS_CONTINUATION_CONTENT_KEY]: true,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: initialEventId,
      },
    });
    let continuationEventId = simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: 'Changing first names',
        format: 'org.matrix.custom.html',
        [APP_BOXEL_CONTINUATION_OF_CONTENT_KEY]: initialEventId,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
            name: 'patchCard',
          },
        ],
        isStreamingFinished: false,
      },
    );

    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    // a call still arriving reads as a streaming row
    await waitFor(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
    );
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .exists();

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first names',
      format: 'org.matrix.custom.html',
      [APP_BOXEL_CONTINUATION_OF_CONTENT_KEY]: initialEventId,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
          name: 'patchCard',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
        {
          id: 'f2da5504-b92f-480a-986a-56ec606d240e',
          name: 'patchCard',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/hassan`,
              patch: { attributes: { firstName: 'Ivana' } },
            },
          }),
        },
      ],
      isStreamingFinished: false,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: continuationEventId,
      },
    });
    await settled();

    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    await waitFor(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
    );
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .exists({ count: 2 }, 'each call still arriving is a streaming row');

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first names',
      format: 'org.matrix.custom.html',
      [APP_BOXEL_CONTINUATION_OF_CONTENT_KEY]: initialEventId,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '6545dc5a-01a1-47d6-b2f7-493d2ff5a0c2',
          name: 'patchCard',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: {
                attributes: { firstName: 'Evie' },
              },
            },
          }),
        },
        {
          id: 'f2da5504-b92f-480a-986a-56ec606d240e',
          name: 'patchCard',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/hassan`,
              patch: { attributes: { firstName: 'Ivana' } },
            },
          }),
        },
      ],
      isStreamingFinished: true,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: continuationEventId,
      },
    });
    await settled();

    assert.dom('[data-test-message-idx]').exists({ count: 1 });
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .doesNotExist('every call has arrived');
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="ready"]')
      .exists({ count: 2 });
  });

  //TODO: unskip when the boxel skills instances have been updated to the new cardDef fields
  skip('command that returns a FileForAttachmentCard result is specially handled to attach the file', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]', { timeout: 10000 });

    // add environment skill
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading hello file',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '0ce51dc1-c819-4d6d-9f4f-77fbf60e9a0a',
          name: 'read-file-for-ai-assistant_a831',
          arguments: JSON.stringify({
            attributes: {
              fileIdentifier: `${testRealmURL}hello.txt`,
            },
          }),
        },
      ],
    });
    let commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE &&
        event.content['m.relates_to']?.key === 'applied',
    );
    assert.strictEqual(
      commandResultEvents.length,
      0,
      'command result event is not dispatched',
    );

    await settled();

    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitFor('[data-test-tool-call-card-idle]');

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists();

    commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE &&
        event.content['m.relates_to']?.key === 'applied',
    );
    assert.strictEqual(
      commandResultEvents.length,
      1,
      'command result event is dispatched',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).attachedFiles.length,
      1,
      'command result event contains an attached file',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).attachedFiles[0].name,
      'hello.txt',
      'command result event contains attached file',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).attachedFiles[0]
        .sourceUrl,
      'http://test-realm/test/hello.txt',
      'command result event contains file whose url was reference in the input of the command as an attached file',
    );
  });

  //TODO: unskip when the boxel skills instances have been updated to the new cardDef fields
  skip('command that returns a CardForAttachmentCard result is specially handled to attach the card', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });
    await settled();

    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]', { timeout: 10000 });

    // add environment skill
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '1ef9a66a-2201-4874-a156-9705acb1ac13',
          name: 'read-card-for-ai-assistant_dd38',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Pet/mango`,
            },
          }),
        },
      ],
    });
    let commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE &&
        event.content['m.relates_to']?.key === 'applied',
    );
    assert.strictEqual(
      commandResultEvents.length,
      0,
      'command result event is not dispatched',
    );

    await settled();

    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitFor('[data-test-tool-call-card-idle]');

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists();

    commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE &&
        event.content['m.relates_to']?.key === 'applied',
    );
    assert.strictEqual(
      commandResultEvents.length,
      1,
      'command result event is dispatched',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).attachedCards.length,
      1,
      'command result event contains an attached file',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).attachedCards[0].name,
      'Mango',
      'command result event contains attached card',
    );
    assert.deepEqual(
      JSON.parse(commandResultEvents[0].content.data).attachedCards[0]
        .sourceUrl,
      'http://test-realm/test/Pet/mango',
      'command result event contains file whose url was reference in the input of the command as an attached file',
    );
  });

  // The host's MessageTool.eventId is captured from the bot message's
  // effectiveEventId at construction time and never refreshes. When a tool_call
  // first appears on a later m.replace event, the bot message's "current"
  // event_id (in room.events) is the m.replace's event_id — but
  // MessageTool.eventId is the parent/original. Emitting a commandResult
  // bound to the parent id can disagree with what ai-bot's `getRoomEvents`
  // reads via /messages, so the host sources the linkage event_id from
  // current room state at execute time.
  test('commandResult event_id is sourced from current room state, not a streaming snapshot', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });

    let commandRequestId = 'cmd-request-id';

    // Streaming event #1: original bot message, no toolRequests yet.
    let streamingEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
    });

    // Streaming event #2: m.replace adding the tool_call. After this,
    // room.events has both events. The latest event with the matching
    // commandRequestId is the m.replace event (replacedEventId), while
    // MessageTool.eventId is streamingEventId because getEffectiveEventId
    // resolves replace events to their parent and updateMessage refreshes
    // content but not eventId. The host emits
    // commandResult.m.relates_to.event_id = replacedEventId — what room.events
    // currently shows for the bot message that owns this tool_call.
    let replacedEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandRequestId,
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Evie' } },
            },
          }),
        },
      ],
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: streamingEventId,
      },
    });

    await settled();
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitFor('[data-test-tool-call-card-idle]');

    // The host's MessageTool must reach 'applied' state once the
    // commandResult is dispatched. _messageCache is keyed by the bot
    // message's effective/parent id (streamingEventId), but the dispatched
    // commandResult.m.relates_to.event_id is the latest m.replace
    // (replacedEventId). updateMessageCommandResult in resources/room.ts has
    // to derive the cache key from the located bot-message event so the
    // m.replace id Y still resolves back to the parent X — otherwise the
    // status flip is silently lost and the UI stays re-applicable.
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists(
        'MessageTool status should flip to applied even though commandResult.m.relates_to.event_id is the m.replace id, not the streaming id the cache is keyed by',
      );

    let commandResultEvents = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content['m.relates_to']?.rel_type ===
          APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );

    assert.strictEqual(
      commandResultEvents.length,
      1,
      'exactly one commandResult should be dispatched',
    );
    assert.strictEqual(
      commandResultEvents[0].content['m.relates_to']?.event_id,
      replacedEventId,
      'commandResult.m.relates_to.event_id should be the bot message event_id currently in room.events that owns the toolRequest, not a stale snapshot of the streaming/original id',
    );
    assert.notStrictEqual(
      commandResultEvents[0].content['m.relates_to']?.event_id,
      streamingEventId,
      'commandResult should not reference the original/streaming event_id once a later event in room.events owns the toolRequest',
    );
  });

  // When a command is applied on a streamed bot message, its commandResult is
  // linked to the latest m.replace edit id Y. On reload the timeline filter
  // strips all m.replace edits, so only the original event X is loaded (with
  // aggregated content) and Y is absent — the result's event_id link dangles.
  // Correlating the result to its command by commandRequestId, not by that
  // event_id, keeps the command rendered as applied.
  test('an applied command on a streamed bot message still renders applied after reload (m.replace edits stripped)', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });

    let commandRequestId = 'cmd-request-id';
    // The edit event Y that owns the commandResult link; reload strips it via
    // the m.replace timeline filter, so no loaded event has this id — the
    // result's m.relates_to.event_id dangles.
    let strippedEditEventId = 'stripped-edit-event-id';

    // The only bot message that survives reload: the original event X with the
    // final edit's content aggregated in, so it carries the command request.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandRequestId,
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Evie' } },
            },
          }),
        },
      ],
    });

    // The persisted commandResult, linked to the stripped edit id Y rather than
    // the surviving original X — exactly what reload loads from the server.
    simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
        commandRequestId,
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: strippedEditEventId,
        },
        data: {},
      },
      { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
    );

    await settled();
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    await waitFor('[data-test-message-idx="0"]');

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists(
        'a command applied before reload still renders applied even though its commandResult links to a stripped m.replace edit id; correlation is by commandRequestId, not the dangling event_id',
      );
  });

  // commandRequestId correlation must resolve the *specific* owning bot
  // message, not just the first one that happens to carry a command request.
  // With two streamed bot messages, an applied result for one must flip only
  // that message; the other stays ready.
  test('an applied commandResult flips only its own bot message, not a sibling message that also carries a command', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'test room 1',
    });

    let firstCommandRequestId = 'first-cmd-request-id';
    let secondCommandRequestId = 'second-cmd-request-id';
    let strippedEditEventId = 'stripped-edit-event-id';

    // First bot message (idx 0): carries a command but is never applied.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Evie',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: firstCommandRequestId,
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Evie' } },
            },
          }),
        },
      ],
    });

    // Second bot message (idx 1): the one whose command was applied pre-reload.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changing first name to Mango',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: secondCommandRequestId,
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Mango' } },
            },
          }),
        },
      ],
    });

    // Applied result for the second message only, linked to a stripped edit id
    // so correlation has to fall through to commandRequestId.
    simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
        commandRequestId: secondCommandRequestId,
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: strippedEditEventId,
        },
        data: {},
      },
      { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
    );

    await settled();
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="test room 1"]');
    await waitFor('[data-test-message-idx="1"]');

    assert
      .dom('[data-test-message-idx="1"] [data-test-tool-call-apply="applied"]')
      .exists(
        'the bot message whose commandRequestId owns the applied result renders applied',
      );
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="ready"]')
      .exists(
        'the sibling bot message, which has no result of its own, stays ready — the applied status did not bleed across messages',
      );
  });

  test('Accept All bar does not flash for an always-auto-executed command (checkCorrectness)', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    // checkCorrectness is on the always-auto-execute list (one of three
    // branches in isAutoExecutableTool). Before the fix, the manual
    // approval bar painted for the ~100ms debounce window before
    // tool-service flipped `acceptingAllRoomIds`; the user saw
    // Accept All / Cancel briefly appear then disappear. The bar must
    // never paint in its manual-approval branch for any auto-executed
    // command, regardless of which condition triggers auto-execute.
    //
    // agentId must match the host's matrix service so the
    // agent-ownership gate in isAutoExecutableTool passes — otherwise
    // the predicate short-circuits to false (the not-our-agent case
    // exercised by acceptance/commands-test.gts) and the bar would show
    // for an unrelated reason.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'checking correctness',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'cs-11647-check-correctness',
          name: 'checkCorrectness',
          arguments: '{}',
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-accept-all]')
      .doesNotExist(
        'Accept All button must not paint in the debounce window before auto-execute starts',
      );

    await settled();
    assert
      .dom('[data-test-accept-all]')
      .doesNotExist(
        'Accept All button still hidden after the auto-execute debounce window elapses',
      );
  });

  test('Accept All bar does not flash for a requiresApproval=false command', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person="Fadhlan"]');
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'auto-exec via skill',
    });
    await settled();
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-name="auto-exec via skill"]', {
      timeout: 10000,
    });

    // The boxel-environment skill declares read-file-for-ai-assistant with
    // requiresApproval=false (see the skill JSON earlier in this module),
    // so MessageTool.requiresApproval is false here — the second
    // isAutoExecutableTool branch. The fix must also suppress the
    // Accept All bar for this path.
    await addSkillToAiAssistant(`${testRealmURL}Skill/boxel-environment`);

    let roomId = document
      .querySelector('[data-test-room]')!
      .getAttribute('data-test-room')!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading hello file',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'cs-11647-no-approval',
          name: 'read-file-for-ai-assistant_a831',
          arguments: JSON.stringify({
            attributes: { fileIdentifier: `${testRealmURL}hello.txt` },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-accept-all]')
      .doesNotExist(
        'Accept All button suppressed for requiresApproval=false commands',
      );
  });

  test('per-command Apply button does not flash Run before auto-execute starts', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    // The per-command Apply button (rendered next to each tool-call message)
    // has the same race as the Accept All bar: between "message lands"
    // and "tool-service starts the run", a ready Run button would
    // briefly render. The fix presents the applying-spinner immediately
    // for any auto-executable command.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'checking correctness',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'cs-11647-apply-button',
          name: 'checkCorrectness',
          arguments: '{}',
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="ready"]')
      .doesNotExist(
        'per-command Apply button must not show the ready/Run state for an auto-executed command',
      );
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applying"]')
      .exists('per-command Apply button shows the applying spinner instead');
    // The data-test-tool-call-card-idle attribute is computed from
    // applyButtonState (not the raw status); while the synthetic 'applying'
    // is on it must NOT mark the card idle. Glimmer omits an attribute
    // bound to a falsy expression, so the coherence check is on attribute
    // presence — the apply button + the card must agree the spinner is
    // up, not just one of them.
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-card-idle]')
      .doesNotExist(
        'data-test-tool-call-card-idle agrees with applyButtonState while the synthetic spinner is on',
      );
  });

  test('stuck-processing helper dispatches an invalid commandResult for each auto-executable command', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    // Verifies the followup-fix for the synthetic-spinner hang flagged in
    // the self-review of this branch: drainToolProcessingQueue must
    // dispatch an `invalid` commandResult when a room is wedged, so the
    // synthetic 'applying' state in room-message-tool.gts falls through
    // to the invalidToolCallState ("Try Anyway") branch instead of pinning
    // a spinner that no terminal event ever clears.
    //
    // Driving the real wait-loop end-to-end is unstable: roomResource is
    // an ember-resources proxy so own-property defines for isProcessing /
    // processingLastStartedAt silently no-op, and there's no public seam
    // to keep the processRoomTask "running" without rewriting the
    // resource itself. Instead, exercise the helper directly with a
    // spied sendToolResultEvent on matrixService — this proves the
    // dispatch shape, the per-command iteration, and the failureReason
    // text without depending on the proxy internals.
    let matrixService = getService('matrix-service');
    let toolService = getService('tool-service');

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'checking correctness',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'cs-11647-stuck-auto',
          name: 'checkCorrectness',
          arguments: '{}',
        },
        {
          id: 'cs-11647-stuck-manual',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Dave' } },
            },
          }),
        },
      ],
      data: {
        context: {
          agentId: matrixService.agentId,
        },
      },
    });
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');

    let roomResource = matrixService.roomResources.get(roomId)!;
    let message = roomResource.messages.find((m: any) => m.tools?.length === 2);
    assert.ok(message, 'two-command bot message lands in the room resource');

    let captured: Array<{ toolCallId: string; failureReason?: string }> = [];
    let originalSend = matrixService.sendToolResultEvent.bind(matrixService);
    (matrixService as any).sendToolResultEvent = async (params: any) => {
      captured.push({
        toolCallId: params.toolCallId,
        failureReason: params.failureReason,
      });
    };
    try {
      await (
        toolService as any
      ).invalidateAutoExecutableToolsForStuckProcessing(
        roomResource,
        roomId,
        message!.eventId,
      );
    } finally {
      (matrixService as any).sendToolResultEvent = originalSend;
    }

    assert.strictEqual(
      captured.length,
      1,
      'only the auto-executable command is invalidated; manual-approval command is left in ready',
    );
    assert.strictEqual(
      captured[0]?.toolCallId,
      'cs-11647-stuck-auto',
      'the dispatched invalid event targets the auto-executable command',
    );
    assert.true(
      (captured[0]?.failureReason ?? '').startsWith(
        'Room processing did not finish within',
      ),
      'failureReason surfaces the stuck-processing cause for the invalidToolCallState alert',
    );
  });

  test('an invalid result is terminal for auto-execution: a later drain pass does not re-resolve the request', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let matrixService = getService('matrix-service');
    let toolService = getService('tool-service');

    // Capture result events without forwarding them. The swallowed event
    // recreates the window where the invalid result has not round-tripped
    // into the room resource yet, so the MessageTool's status still reads
    // 'ready' — the window in which a second drain pass used to re-validate
    // the request and post a contradictory second result (CS-12103's
    // invalid-then-applied signature).
    let captured: Array<{ toolCallId: string; status: string }> = [];
    let originalSend = matrixService.sendToolResultEvent.bind(matrixService);
    (matrixService as any).sendToolResultEvent = async (params: any) => {
      captured.push({ toolCallId: params.toolCallId, status: params.status });
    };
    try {
      let eventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'Do the thing',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: 'cs-12103-invalid-terminal',
            name: 'no-such-command',
            arguments: JSON.stringify({
              description: 'do it',
              attributes: {},
            }),
          },
        ],
        data: {
          context: {
            agentId: matrixService.agentId,
          },
        },
      });
      await settled();

      assert.deepEqual(
        captured,
        [{ toolCallId: 'cs-12103-invalid-terminal', status: 'invalid' }],
        'validation resolves the request invalid exactly once',
      );
      assert.true(
        toolService.claimedToolRequestIds.has('cs-12103-invalid-terminal'),
        'the terminal resolution is recorded locally, not just in the (still in-flight) result event',
      );

      // A later pass over the same event — e.g. a trailing m.replace
      // re-queuing it — must not re-validate a request the model has
      // already been told failed.
      toolService.queueEventForToolProcessing({
        event_id: eventId,
        room_id: roomId,
        content: {} as any,
      });
      await settled();

      assert.strictEqual(
        captured.length,
        1,
        'the resolved request gets no second result and is not executed',
      );
    } finally {
      (matrixService as any).sendToolResultEvent = originalSend;
    }
  });

  test('overlapping drain passes resolve a tool request exactly once', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let matrixService = getService('matrix-service');
    let toolService = getService('tool-service');

    // Capture result events without forwarding them, so room state never
    // reflects the first resolution and cannot mask a second one — each
    // pass sees the request exactly as its concurrent sibling does.
    let captured: Array<{ toolCallId: string; status: string }> = [];
    let originalSend = matrixService.sendToolResultEvent.bind(matrixService);
    (matrixService as any).sendToolResultEvent = async (params: any) => {
      captured.push({ toolCallId: params.toolCallId, status: params.status });
    };
    // The message arrives owned by a different agent, so the timeline-driven
    // drain leaves it unresolved; the deliberately-overlapping passes below
    // are then the only resolvers in play.
    let overlapAgentId = 'overlap-test-agent';
    let originalAgentId = matrixService.agentId;
    try {
      let eventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'Do the thing',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: 'overlap-victim',
            name: 'checkCorrectness',
            arguments: 'not parseable json, so validation resolves invalid',
          },
        ],
        data: {
          context: {
            agentId: overlapAgentId,
          },
        },
      });
      await settled();
      assert.strictEqual(
        captured.length,
        0,
        'the not-our-agent message is left unresolved by the timeline drain',
      );

      matrixService.agentId = overlapAgentId;

      // Reproduce the window where two drain passes run concurrently over
      // the same request: the drain's flush promise releases every waiter
      // at once, so a pass can start while another is parked inside
      // validate() — after that pass checked the guards but before it
      // recorded any resolution. Pass one is started and given one
      // microtask to snapshot the queue and park inside validate; pass two
      // then processes the re-queued event during that window.
      let svc = toolService as any;
      svc.toolProcessingEventQueue.push(`${roomId}|${eventId}`);
      let firstPass = svc.drainToolProcessingQueue();
      await Promise.resolve();
      svc.flushToolProcessingQueue = undefined;
      svc.toolProcessingEventQueue.push(`${roomId}|${eventId}`);
      let secondPass = svc.drainToolProcessingQueue();
      await Promise.all([firstPass, secondPass]);
      await settled();

      assert.deepEqual(
        captured,
        [{ toolCallId: 'overlap-victim', status: 'invalid' }],
        'the request gets exactly one terminal result across both passes',
      );
    } finally {
      matrixService.agentId = originalAgentId;
      (matrixService as any).sendToolResultEvent = originalSend;
    }
  });

  // The tool-resolution race tests below use a host tool from a skill that is
  // not enabled in the room: the model learned about it from an earlier
  // readRealmFile result. Resolving that tool loads the skill through the
  // store, and nothing else in the room loads it, so holding that load holds
  // exactly this tool's resolution.
  const discoveredSkillUrl = `${testRealmURL}Skill/boxel-environment`;
  const discoveredHostToolName = buildToolFunctionNameFromResolvedRef({
    module: '@cardstack/boxel-host/commands/read-file-for-ai-assistant',
    name: 'default',
  });

  // The readRealmFile result that teaches the room the host tool.
  function simulateDiscoveredToolResult(roomId: string) {
    simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
        commandRequestId: 'earlier-skill-read',
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: 'earlier-bot-message',
        },
        data: {
          attachedFiles: [],
          discoveredTools: [
            {
              sourceSkillUrl: discoveredSkillUrl,
              codeRef: {
                module:
                  '@cardstack/boxel-host/commands/read-file-for-ai-assistant',
                name: 'default',
              },
              functionName: discoveredHostToolName,
              requiresApproval: false,
              definition: {
                type: 'function',
                function: {
                  name: discoveredHostToolName,
                  description: 'Read a file',
                  parameters: { type: 'object', properties: {} },
                },
              },
            },
          ],
        },
      },
      { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
    );
  }

  // Seeds the readRealmFile result that teaches the room the host tool, then
  // the streaming bot message a later final edit replaces. Returns that
  // message's event id.
  async function seedDiscoveredHostToolTurn(roomId: string) {
    let agentId = getService('matrix-service').agentId;
    simulateDiscoveredToolResult(roomId);

    let streamingEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
      data: { context: { agentId } },
    });
    await settled();
    return streamingEventId;
  }

  // Holds every store load of the discovered skill until released, so every
  // resolution of its tool stays in flight.
  //
  // The drain's validation timeout runs while the hold is in place, so the
  // hold also raises that timeout. Otherwise the time the test holds the load
  // is taken from the time the validation has for the loads after the
  // release, and on a busy runner the tool fails with a validation timeout
  // instead of running.
  function holdDiscoveredSkillLoads() {
    let store = getService('store');
    let toolService = getService('tool-service');
    let originalValidateTimeoutMs = toolService.validateTimeoutMs;
    toolService.validateTimeoutMs = 60_000;
    let release = new Deferred<void>();
    let heldLoads = 0;
    let originalGet = store.get;
    (store as any).get = async (id: string, ...rest: unknown[]) => {
      if (id === discoveredSkillUrl) {
        heldLoads++;
        await release.promise;
      }
      return (originalGet as any).call(store, id, ...rest);
    };
    return {
      get heldLoads() {
        return heldLoads;
      },
      async reached() {
        await waitUntil(() => heldLoads > 0, {
          timeout: 5000,
          timeoutMessage:
            'the final edit never started resolving the discovered host tool (no load of its skill within 5s)',
        });
      },
      release() {
        release.fulfill();
        (store as any).get = originalGet;
        toolService.validateTimeoutMs = originalValidateTimeoutMs;
      },
    };
  }

  // Fails every store load of the discovered skill, so its tool never
  // resolves to a command.
  function failDiscoveredSkillLoads() {
    let store = getService('store');
    let originalGet = store.get;
    (store as any).get = async (id: string, ...rest: unknown[]) => {
      if (id === discoveredSkillUrl) {
        throw new Error('simulated skill load failure');
      }
      return (originalGet as any).call(store, id, ...rest);
    };
    return {
      restore() {
        (store as any).get = originalGet;
      },
    };
  }

  // The declaring skill loads, but importing the tool's command module
  // throws, so resolving the tool rejects rather than finding no command.
  // Patched on the prototype so a loader reset mid-test is covered too.
  function failCommandModuleImport() {
    let loaderPrototype = Object.getPrototypeOf(
      getService('loader-service').loader,
    );
    let originalImport = loaderPrototype.import;
    let importsRefused = 0;
    loaderPrototype.import = async function (
      this: unknown,
      moduleId: string,
      ...rest: unknown[]
    ) {
      if (String(moduleId).includes('read-file-for-ai-assistant')) {
        importsRefused++;
        throw new Error('simulated command module load failure');
      }
      return originalImport.call(this, moduleId, ...rest);
    };
    return {
      get importsRefused() {
        return importsRefused;
      },
      restore() {
        loaderPrototype.import = originalImport;
      },
    };
  }

  function finalEditWithHostTool(
    streamingEventId: string,
    body: string,
    toolRequests: Record<string, unknown>[],
  ) {
    return {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        ...toolRequests,
        {
          id: 'slow-host-read',
          name: discoveredHostToolName,
          arguments: JSON.stringify({
            attributes: { fileIdentifier: `${testRealmURL}hello.txt` },
          }),
        },
      ],
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: streamingEventId,
      },
      data: { context: { agentId: getService('matrix-service').agentId } },
    };
  }

  // Waits until the tool drain is validating the request — which, while its
  // tool's resolution is held, means it is waiting on that resolution.
  async function drainIsValidating(toolCallId: string) {
    let toolService = getService('tool-service') as any;
    await waitUntil(() => toolService.validationSteps.has(toolCallId), {
      timeout: 5000,
      timeoutMessage: `the tool drain never started validating ${toolCallId}`,
    });
  }

  test('a host tool whose resolution outlasts a room-processing restart still runs', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    let hold = holdDiscoveredSkillLoads();
    try {
      // The finished message carries a bot-run tool followed by the host
      // tool, whose resolution now waits on the held skill load.
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', [
          {
            id: 'bot-run-read',
            name: 'readRealmFile',
            arguments: JSON.stringify({ path: 'hello.txt' }),
            executedBy: AI_BOT_EXECUTOR,
          },
        ]),
      );
      await hold.reached();

      // The bot's own result for its tool lands while the host tool is still
      // being resolved, restarting room processing and letting the tool drain
      // run before the resolution finishes.
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'bot-run-read',
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: streamingEventId,
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
      await drainIsValidating('slow-host-read');
      assert.strictEqual(
        hold.heldLoads,
        1,
        'neither the restarted room pass nor the drain starts a second resolution',
      );
    } finally {
      hold.release();
    }
    await settled();

    let hostToolResults = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'slow-host-read',
    );
    assert.strictEqual(
      hostToolResults.length,
      1,
      'the host tool resolved after the restart is run and its result posted',
    );
    assert.strictEqual(
      hostToolResults[0]?.content['m.relates_to']?.key,
      'applied',
      `the host tool ran successfully (failure reason: ${
        hostToolResults[0]?.content.failureReason ?? 'none'
      })`,
    );
    assert
      .dom('[data-test-tool-call-apply="applying"]')
      .doesNotExist('no tool is left spinning in the applying state');
  });

  // Pins isStreamingFinished as a synchronous content flag, independent of
  // tool resolution: the preview gate in
  // RoomResource.hydrateResponseStreamPreview reads it to drop a stale
  // preview, so a straggler preview arriving while the final edit's tool is
  // still resolving must not overwrite the finalized body.
  test('a response-stream preview that arrives while the final edit resolves its tools does not overwrite it', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);
    let matrixService = getService('matrix-service');

    let hold = holdDiscoveredSkillLoads();
    try {
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'The final answer.', []),
      );
      await hold.reached();

      // A late to-device preview for the same turn arrives while the final
      // edit's tool resolution is held.
      simulateToDeviceEvent(
        APP_BOXEL_RESPONSE_STREAM_EVENT_TYPE,
        {
          roomId,
          parentEventId: streamingEventId,
          sequence: 99,
          body: 'A stale preview.',
          reasoning: '',
          toolRequests: [],
        },
        matrixService.aiBotUserId,
      );
      await delay(100);
    } finally {
      hold.release();
    }
    await settled();

    let message = matrixService.roomResources
      .get(roomId)!
      .messageForEventId(streamingEventId)!;
    assert.strictEqual(
      message.body,
      'The final answer.',
      'the final edit keeps its body',
    );
    assert.true(message.isStreamingFinished, 'the message stays finished');
    assert
      .dom(`[data-test-room="${roomId}"]`)
      .doesNotContainText('A stale preview.');
  });

  test('a host tool whose command never resolves gets a terminal invalid result and the room keeps processing', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    let fail = failDiscoveredSkillLoads();
    try {
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', []),
      );
      await settled();
    } finally {
      fail.restore();
    }
    await settled();

    let hostToolResults = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'slow-host-read',
    );
    assert.strictEqual(
      hostToolResults.length,
      1,
      'exactly one terminal result is posted for the request that never resolved',
    );
    assert.strictEqual(
      hostToolResults[0]?.content['m.relates_to']?.key,
      'invalid',
      'the unresolvable tool is reported invalid',
    );
    assert
      .dom('[data-test-tool-call-apply="applying"]')
      .doesNotExist('no tool is left spinning in the applying state');

    // The failing resolution must not poison room processing: a later bot
    // message in the same room still loads and renders.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Still alive',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      data: { context: { agentId: getService('matrix-service').agentId } },
    });
    await settled();
    assert
      .dom(`[data-test-room="${roomId}"]`)
      .containsText('Still alive', 'the room keeps processing later events');
  });

  test('a host tool renamed by the final edit runs as the renamed tool, not the stale one', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    // A streamed chunk names the request with a name that is not complete
    // yet, which resolves to no command.
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        { id: 'slow-host-read', name: 'read-file-for' },
      ],
      'm.relates_to': { rel_type: 'm.replace', event_id: streamingEventId },
      data: { context: { agentId: getService('matrix-service').agentId } },
    });
    await settled();

    let hold = holdDiscoveredSkillLoads();
    try {
      // The final edit renames it to the discovered host tool, whose
      // resolution is held.
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', []),
      );
      await hold.reached();
      await drainIsValidating('slow-host-read');
      assert.strictEqual(
        getRoomEvents(roomId).filter(
          (event) =>
            event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
            event.content.commandRequestId === 'slow-host-read',
        ).length,
        0,
        'the drain waits for the renamed tool instead of validating the stale name',
      );
    } finally {
      hold.release();
    }
    await settled();

    let hostToolResults = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'slow-host-read',
    );
    assert.strictEqual(hostToolResults.length, 1, 'exactly one result');
    assert.strictEqual(
      hostToolResults[0]?.content['m.relates_to']?.key,
      'applied',
      `the renamed tool ran (failure reason: ${
        hostToolResults[0]?.content.failureReason ?? 'none'
      })`,
    );
  });

  test('a call that already has a result is not answered again when its command no longer resolves', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    // As on a reload that replays history: the finished request and its
    // result arrive together, while its command no longer resolves.
    let fail = failDiscoveredSkillLoads();
    try {
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', []),
      );
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'slow-host-read',
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: streamingEventId,
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
      await settled();
    } finally {
      fail.restore();
    }

    let hostToolResults = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'slow-host-read',
    );
    assert.deepEqual(
      hostToolResults.map((event) => event.content['m.relates_to']?.key),
      ['applied'],
      'only the existing result, no contradictory invalid',
    );
  });

  test('a call whose command fails to load gets a terminal invalid result saying it could not be prepared', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    // This test is about the rejection, not the validation timeout. On a busy
    // runner, loading the declaring skill before the import can take longer
    // than the 3s test timeout, and then the call fails for the timeout.
    let toolService = getService('tool-service');
    let originalValidateTimeoutMs = toolService.validateTimeoutMs;
    toolService.validateTimeoutMs = 60_000;
    let fail = failCommandModuleImport();
    try {
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', []),
      );
      await settled();
    } finally {
      fail.restore();
      toolService.validateTimeoutMs = originalValidateTimeoutMs;
    }

    let hostToolResults = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'slow-host-read',
    );
    assert.strictEqual(hostToolResults.length, 1, 'exactly one result');
    assert.strictEqual(
      hostToolResults[0]?.content['m.relates_to']?.key,
      'invalid',
      'the call is reported invalid',
    );
    assert.true(
      String(hostToolResults[0]?.content.failureReason).includes(
        'could not be prepared (simulated command module load failure)',
      ),
      `the reason names the load failure: ${hostToolResults[0]?.content.failureReason}`,
    );
    assert
      .dom('[data-test-tool-call-apply="applying"]')
      .doesNotExist('no tool is left spinning in the applying state');
  });

  test('a validation that times out and then finds the call invalid leaves only the failed result', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    // Hold the skill load past a short validation timeout, so the drain sends
    // a failed result for the timeout. Then let the resolve continue into an
    // import that throws, so the validation that kept running finds the call
    // invalid after the drain has already answered it.
    let toolService = getService('tool-service');
    let originalValidateTimeoutMs = toolService.validateTimeoutMs;
    let hold = holdDiscoveredSkillLoads();
    toolService.validateTimeoutMs = 200;
    let fail = failCommandModuleImport();
    let toolResults = () =>
      getRoomEvents(roomId).filter(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content.commandRequestId === 'slow-host-read',
      );
    try {
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', []),
      );
      await hold.reached();
      await waitUntil(() => toolResults().length > 0, {
        timeout: 5000,
        timeoutMessage: 'the drain never reported the validation timeout',
      });
    } finally {
      hold.release();
    }
    try {
      // `settled()` does not wait for a validation the drain stopped waiting
      // for, so wait for it to end explicitly.
      await waitUntil(() => toolService.validationsInFlight === 0, {
        timeout: 10_000,
        timeoutMessage: 'the timed-out validation never finished',
      });
      await settled();
    } finally {
      fail.restore();
      toolService.validateTimeoutMs = originalValidateTimeoutMs;
    }

    assert.true(
      fail.importsRefused > 0,
      'the timed-out validation went on to the command module import',
    );
    assert.deepEqual(
      toolResults().map((event) => event.content['m.relates_to']?.key),
      ['failed'],
      'only the timeout result, no contradictory invalid',
    );
  });

  test('a call whose invalid result cannot be sent still gets a failed result', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let streamingEventId = await seedDiscoveredHostToolTurn(roomId);

    // The call is invalid because its command module fails to load, and the
    // send of that invalid result fails.
    let toolService = getService('tool-service');
    let originalValidateTimeoutMs = toolService.validateTimeoutMs;
    toolService.validateTimeoutMs = 60_000;
    let matrixService = getService('matrix-service');
    let originalSend = matrixService.sendToolResultEvent;
    let refusedSends = 0;
    (matrixService as any).sendToolResultEvent = async function (
      params: { status: string },
      ...rest: unknown[]
    ) {
      if (params.status === 'invalid') {
        refusedSends++;
        throw new Error('simulated invalid result send failure');
      }
      return (originalSend as any).call(matrixService, params, ...rest);
    };
    let fail = failCommandModuleImport();
    try {
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        finalEditWithHostTool(streamingEventId, 'Reading', []),
      );
      await settled();
    } finally {
      fail.restore();
      (matrixService as any).sendToolResultEvent = originalSend;
      toolService.validateTimeoutMs = originalValidateTimeoutMs;
    }

    let hostToolResults = getRoomEvents(roomId).filter(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'slow-host-read',
    );
    assert.strictEqual(refusedSends, 1, 'the invalid result was refused');
    assert.deepEqual(
      hostToolResults.map((event) => event.content['m.relates_to']?.key),
      ['failed'],
      'the call still gets a terminal result',
    );
    let failureReason = String(hostToolResults[0]?.content.failureReason);
    assert.true(
      failureReason.includes(
        'could not be prepared (simulated command module load failure)',
      ),
      `the reason still says why the call was invalid: ${failureReason}`,
    );
    assert.true(
      failureReason.includes('simulated invalid result send failure'),
      `the reason names the send failure: ${failureReason}`,
    );
  });

  test("another agent's call that first resolved to no command is resolved again when its request finishes", async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let otherAgentContext = { context: { agentId: 'another-agent' } };

    // Another agent's turn streams a call to the host tool before the room
    // has learned where that tool is declared, so it resolves to no command.
    let streamingEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        { id: 'other-agent-read', name: discoveredHostToolName },
      ],
      data: otherAgentContext,
    });
    await settled();
    let roomResource = getService('matrix-service').roomResources.get(roomId)!;
    let tool = () =>
      roomResource
        .messageForEventId(streamingEventId)!
        .tools.find((t) => t.id === 'other-agent-read')!;
    assert.strictEqual(tool().codeRef, undefined, 'no command is found yet');

    // The result that declares the tool lands, then the request finishes.
    simulateDiscoveredToolResult(roomId);
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Reading',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'other-agent-read',
          name: discoveredHostToolName,
          arguments: JSON.stringify({
            attributes: { fileIdentifier: `${testRealmURL}hello.txt` },
          }),
        },
      ],
      'm.relates_to': { rel_type: 'm.replace', event_id: streamingEventId },
      data: otherAgentContext,
    });
    await settled();

    assert.strictEqual(
      tool().codeRef?.module,
      '@cardstack/boxel-host/commands/read-file-for-ai-assistant',
      "the finished call resolves to its command in a tab whose drain doesn't run it",
    );
    assert.strictEqual(tool().actionVerb, 'Send', "the command's action verb");
    assert.strictEqual(
      getRoomEvents(roomId).filter(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content.commandRequestId === 'other-agent-read',
      ).length,
      0,
      "this tab does not run another agent's call",
    );
  });

  test('Accept All bar still renders for a command that requires user approval', async function (assert) {
    let roomId = await renderAiAssistantPanel(`${testRealmURL}Person/fadhlan`);

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'patching',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'cs-11647-patch',
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Dave' } },
            },
          }),
        },
      ],
    });

    await waitFor('[data-test-accept-all]');
    assert
      .dom('[data-test-accept-all]')
      .exists(
        'manual approval bar still renders for commands that need user approval',
      );
    assert
      .dom('[data-test-stop-generating]')
      .doesNotExist(
        'nothing runs until the user approves, so there is no Stop',
      );
  });

  // Passes every tool's validation, after `release()` when held (every tool,
  // or only those in `heldToolIds`), and records each tool result the host
  // sends (still sending it).
  function stubToolValidation({
    held = false,
    heldToolIds,
    rejectSend,
  }: {
    held?: boolean;
    heldToolIds?: string[];
    // Makes the send of a matching result fail, as a lost connection would.
    rejectSend?: (params: { status: string }) => boolean;
  } = {}) {
    let toolService = getService('tool-service');
    let matrixService = getService('matrix-service');
    let release!: () => void;
    let released =
      held || heldToolIds
        ? new Promise<void>((resolve) => (release = resolve))
        : Promise.resolve();
    let validating = new Set<string>();
    let originalValidate = toolService.validate;
    toolService.validate = async (messageTool) => {
      if (messageTool.id) {
        validating.add(messageTool.id);
      }
      if (!heldToolIds || heldToolIds.includes(messageTool.id ?? '')) {
        await released;
      }
      return { valid: true };
    };
    let results: Array<{
      toolCallId: string;
      status: string;
      failureReason?: string;
      resumesAssistant?: boolean;
    }> = [];
    let originalSend = matrixService.sendToolResultEvent;
    matrixService.sendToolResultEvent = async function (
      this: typeof matrixService,
      params: Parameters<typeof originalSend>[0],
    ) {
      results.push({
        toolCallId: params.toolCallId,
        status: params.status,
        failureReason: params.failureReason,
        resumesAssistant: params.resumesAssistant,
      });
      if (rejectSend?.(params)) {
        throw new Error('the result could not be sent');
      }
      return originalSend.call(this, params);
    };
    return {
      results,
      validating,
      release: () => release?.(),
      restore() {
        release?.();
        toolService.validate = originalValidate;
        matrixService.sendToolResultEvent = originalSend;
      },
    };
  }

  function checkCorrectnessCall(toolCallId: string) {
    return {
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        { id: toolCallId, name: 'checkCorrectness', arguments: '{}' },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    };
  }

  // The answer streams, the user stops it, and the answer's final edit then
  // carries a tool call — a call the stop has to keep from starting.
  async function stopWhileStreaming(
    roomId: string,
    toolCallId: string,
    stop: () => Promise<void>,
    toolRequests: object = checkCorrectnessCall(toolCallId),
  ) {
    let streamingEventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Checking',
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await waitFor('[data-test-stop-generating]');
    await stop();
    // the stop has taken once Stop is gone: nothing runs yet, so the cap
    // glides closed over a beat
    await waitUntil(
      () => !document.querySelector('[data-test-stop-generating]'),
      { timeout: 5000 },
    );
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Checking correctness',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      ...toolRequests,
      'm.relates_to': { rel_type: 'm.replace', event_id: streamingEventId },
    });
    return streamingEventId;
  }

  // A patch of the test realm's Person card, which the user must apply by
  // hand in the room's default mode.
  function patchPersonCall(toolCallId: string) {
    return {
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: toolCallId,
          name: 'patchCardInstance',
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/fadhlan`,
              patch: { attributes: { firstName: 'Dave' } },
            },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    };
  }

  test('Stop is offered while a tool of the answer runs', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation({ held: true });
    try {
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'checking correctness',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        ...checkCorrectnessCall('running-tool'),
      });
      await waitFor('[data-test-stop-generating]');
      assert
        .dom('[data-test-ai-assistant-action-bar]')
        .containsText('Running tools', 'the bar says tools are running');
    } finally {
      stub.restore();
    }
  });

  test('a tool the user stopped before it started never runs', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    try {
      await stopWhileStreaming(roomId, 'stopped-before-run', () =>
        click('[data-test-stop-generating]'),
      );
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(stub.results),
        JSON.stringify([
          {
            toolCallId: 'stopped-before-run',
            status: 'canceled',
            failureReason: STOPPED_TOOL_CALL_REASON,
          },
        ]),
        'the tool is answered as canceled instead of run',
      );
      assert
        .dom('[data-test-tool-call-apply="canceled"]')
        .exists('the tool reads as canceled');
      assert
        .dom('[data-test-stop-generating]')
        .doesNotExist('Stop is not offered again for the stopped loop');
    } finally {
      stub.restore();
    }
  });

  test("a stop sent from the user's other client keeps a tool here from starting", async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    try {
      await stopWhileStreaming(roomId, 'stopped-elsewhere', async () => {
        simulateRemoteMessage(
          roomId,
          '@testuser:localhost',
          {},
          { type: APP_BOXEL_STOP_GENERATING_EVENT_TYPE },
        );
      });
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(
          stub.results.map(({ toolCallId, status }) => ({
            toolCallId,
            status,
          })),
        ),
        JSON.stringify([
          { toolCallId: 'stopped-elsewhere', status: 'canceled' },
        ]),
      );
    } finally {
      stub.restore();
    }
  });

  test('a stop whose timestamp reads earlier than the answer still stops that answer', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    try {
      // A stop's local echo carries the client's clock, which can run behind
      // the server's; here it reads earlier than every other event.
      await stopWhileStreaming(
        roomId,
        'stopped-with-skewed-clock',
        async () => {
          simulateRemoteMessage(
            roomId,
            '@testuser:localhost',
            {},
            {
              type: APP_BOXEL_STOP_GENERATING_EVENT_TYPE,
              origin_server_ts: 1,
            },
          );
        },
      );
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(
          stub.results.map(({ toolCallId, status }) => ({
            toolCallId,
            status,
          })),
        ),
        JSON.stringify([
          { toolCallId: 'stopped-with-skewed-clock', status: 'canceled' },
        ]),
      );
    } finally {
      stub.restore();
    }
  });

  test('a stop the server has not confirmed yet holds although its clock reads earlier than the prompt', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    let releaseSend!: () => void;
    // Holds only the first send, the stop; the tool results after it go out.
    let held = false;
    mockMatrixUtils.setSendEventInterceptor(async () => {
      if (held) {
        return;
      }
      held = true;
      await new Promise<void>((resolve) => (releaseSend = resolve));
    });
    try {
      // The server's clock runs an hour ahead of this client's, so the stop's
      // local echo, stamped by this client, reads earlier than the prompt.
      let serverAhead = Date.now() + 60 * 60 * 1000;
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {
          body: 'check it',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
        },
        { origin_server_ts: serverAhead },
      );
      let streamingEventId = simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Checking',
          format: 'org.matrix.custom.html',
          isStreamingFinished: false,
          data: {
            context: { agentId: getService('matrix-service').agentId },
          },
        },
        { origin_server_ts: serverAhead + 1 },
      );
      await waitFor('[data-test-stop-generating]');

      // The send is held, so the stop stays a local echo.
      let matrixService = getService('matrix-service');
      void matrixService.sendStopGeneratingEvent(roomId);
      let roomResource = matrixService.roomResources.get(roomId)!;
      await waitUntil(() =>
        roomResource.events.some(
          (event) =>
            (event.type as string) === APP_BOXEL_STOP_GENERATING_EVENT_TYPE &&
            event.status === 'sending',
        ),
      );

      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Checking correctness',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          ...checkCorrectnessCall('stopped-while-sending'),
          'm.relates_to': { rel_type: 'm.replace', event_id: streamingEventId },
        },
        { origin_server_ts: serverAhead + 2 },
      );
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(
          stub.results.map(({ toolCallId, status }) => ({
            toolCallId,
            status,
          })),
        ),
        JSON.stringify([
          { toolCallId: 'stopped-while-sending', status: 'canceled' },
        ]),
      );
    } finally {
      mockMatrixUtils.setSendEventInterceptor(undefined);
      releaseSend?.();
      stub.restore();
    }
  });

  test("a stop during a later tool's validation keeps the tools validated before it from starting", async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation({ heldToolIds: ['validated-last'] });
    try {
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'checking correctness twice',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          { id: 'validated-first', name: 'checkCorrectness', arguments: '{}' },
          { id: 'validated-last', name: 'checkCorrectness', arguments: '{}' },
        ],
        data: {
          context: { agentId: getService('matrix-service').agentId },
        },
      });
      // The first tool has passed validation and waits for the second.
      await waitUntil(() => stub.validating.has('validated-last'), {
        timeout: 10000,
      });
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {},
        { type: APP_BOXEL_STOP_GENERATING_EVENT_TYPE },
      );
      let roomResource =
        getService('matrix-service').roomResources.get(roomId)!;
      await waitUntil(() => roomResource.stopState.inForce !== undefined);
      stub.release();

      await waitUntil(() => stub.results.length === 2, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(
          stub.results.map(({ toolCallId, status }) => ({
            toolCallId,
            status,
          })),
        ),
        JSON.stringify([
          { toolCallId: 'validated-first', status: 'canceled' },
          { toolCallId: 'validated-last', status: 'canceled' },
        ]),
        'neither tool had started when the user stopped, so neither runs',
      );
    } finally {
      stub.restore();
    }
  });

  test("Stop is not offered for a tool another of the user's clients runs", async function (assert) {
    let roomId = await renderAiAssistantPanel();
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'checking correctness',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        { id: 'other-client-tool', name: 'checkCorrectness', arguments: '{}' },
      ],
      data: { context: { agentId: 'another-client-agent' } },
    });
    // the call is asked in its row while the row is in view, and in the
    // cap only while it is not
    let offered =
      '[data-test-accept-all], [data-test-tool-call-id="other-client-tool"] [data-test-pretui-tool-gate-action="apply"]';
    await waitFor(offered);
    assert
      .dom('[data-test-stop-generating]')
      .doesNotExist('only the client that runs the tool offers Stop for it');
    assert.dom(offered).exists('this client offers the call like any other');
  });

  test('a message from the user after a stop lets the next tools run', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    try {
      await stopWhileStreaming(roomId, 'stopped-first', () =>
        click('[data-test-stop-generating]'),
      );
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });

      simulateRemoteMessage(roomId, '@testuser:localhost', {
        body: 'try again',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
      });
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'checking correctness again',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        ...checkCorrectnessCall('after-new-message'),
      });
      await waitUntil(
        () => stub.results.some((r) => r.toolCallId === 'after-new-message'),
        { timeout: 20000 },
      );
      await settled();
      assert.notStrictEqual(
        stub.results.find((r) => r.toolCallId === 'after-new-message')?.status,
        'canceled',
        'the stop no longer applies after the user writes again',
      );
    } finally {
      stub.restore();
    }
  });

  test('running a tool of the stopped answer by hand resumes the assistant', async function (assert) {
    let roomId = await renderAiAssistantPanel(`${testRealmURL}Person/fadhlan`);
    let stub = stubToolValidation();
    try {
      await stopWhileStreaming(
        roomId,
        'run-after-stop',
        () => click('[data-test-stop-generating]'),
        patchPersonCall('run-after-stop'),
      );
      await waitFor('[data-test-tool-call-apply="ready"]');
      let roomResource =
        getService('matrix-service').roomResources.get(roomId)!;
      assert.ok(roomResource.stopState.inForce, 'the stop is in force');

      await click('[data-test-pretui-tool-gate-action="apply"]');
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(stub.results),
        JSON.stringify([
          {
            toolCallId: 'run-after-stop',
            status: 'applied',
            resumesAssistant: true,
          },
        ]),
        'the result says the user asked for the call to go ahead',
      );
      assert.notOk(roomResource.stopState.inForce, 'the result lifts the stop');

      simulateRemoteMessage(roomId, '@aibot:localhost', {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: 'Applied, now',
        format: 'org.matrix.custom.html',
        isStreamingFinished: false,
        data: {
          context: { agentId: getService('matrix-service').agentId },
        },
      });
      await waitFor('[data-test-stop-generating]');
      assert
        .dom('[data-test-stop-generating]')
        .exists('Stop is offered again for the answer that follows');
    } finally {
      stub.restore();
    }
  });

  test('every answer sends a result; the last call waiting on a message also gets a reaction', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    let matrixService = getService('matrix-service');
    let originalReact = matrixService.sendReactionEvent;
    let reactions: Array<{ eventId: string; key: string }> = [];
    matrixService.sendReactionEvent = async (_roomId, eventId, key) => {
      reactions.push({ eventId, key });
      return { event_id: '$reaction' } as any;
    };
    try {
      let eventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'may I read these?',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: ['approved-read', 'declined-read'].map(
          (id) => ({
            id,
            name: 'readUrl',
            arguments: JSON.stringify({ url: `https://example.com/${id}` }),
            executedBy: AI_BOT_EXECUTOR,
            approvalRequired: true,
          }),
        ),
      });
      let roomResource =
        getService('matrix-service').roomResources.get(roomId)!;
      await waitUntil(() => roomResource.messages[0]?.tools.length === 2, {
        timeout: 10000,
      });
      let [approved, declined] = roomResource.messages[0]!.tools;
      let toolService = getService('tool-service');
      await toolService.answerApproval.unlinked().perform(approved, 'approve');
      await toolService.answerApproval.unlinked().perform(declined, 'decline');
      await settled();
      assert.strictEqual(
        JSON.stringify(
          stub.results.map(({ toolCallId, status, resumesAssistant }) => ({
            toolCallId,
            status,
            resumesAssistant,
          })),
        ),
        JSON.stringify([
          {
            toolCallId: 'approved-read',
            status: 'approved',
            resumesAssistant: true,
          },
          { toolCallId: 'declined-read', status: 'invalid' },
        ]),
        'each answer is a result ai-bot acts on',
      );
      assert.deepEqual(
        reactions,
        [{ eventId: eventId as string, key: '👎' }],
        'only the last call waiting on the message adds a 👎, since a reaction answers the whole message',
      );
    } finally {
      matrixService.sendReactionEvent = originalReact;
      stub.restore();
    }
  });

  test('a reaction after each call has its result changes neither answer', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let eventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'may I read these?',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: ['approved-read', 'declined-read'].map(
        (id) => ({
          id,
          name: 'readUrl',
          arguments: JSON.stringify({ url: `https://example.com/${id}` }),
          executedBy: AI_BOT_EXECUTOR,
          approvalRequired: true,
        }),
      ),
    });
    let roomResource = getService('matrix-service').roomResources.get(roomId)!;
    await waitUntil(() => roomResource.messages[0]?.tools.length === 2, {
      timeout: 10000,
    });
    for (let [commandRequestId, key] of [
      ['approved-read', 'approved'],
      ['declined-read', 'invalid'],
    ]) {
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key,
            event_id: eventId,
          },
          data: {},
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
    }
    simulateRemoteMessage(
      roomId,
      '@testuser:localhost',
      {
        'm.relates_to': {
          rel_type: 'm.annotation',
          event_id: eventId,
          key: '👎',
        },
      },
      { type: 'm.reaction' },
    );
    await settled();
    let [approved, declined] = roomResource.messages[0]!.tools;
    assert.strictEqual(approved!.toolCallStatus, 'approved');
    assert.strictEqual(
      approved!.approvalAnswer,
      undefined,
      'the 👎 that follows the last answer does not decline the approved call',
    );
    assert.strictEqual(declined!.toolCallStatus, 'invalid');
  });

  test('a 👍 from a room member approves the held call and says who', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation();
    try {
      let eventId = simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'may I read this?',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: 'held-read',
            name: 'readUrl',
            arguments: JSON.stringify({ url: 'https://example.com/a' }),
            executedBy: AI_BOT_EXECUTOR,
            approvalRequired: true,
          },
        ],
      });
      await waitFor(
        '[data-test-tool-call-id="held-read"] [data-test-tool-call-approval]',
      );
      simulateRemoteMessage(
        roomId,
        '@rupert:localhost',
        {
          'm.relates_to': {
            rel_type: 'm.annotation',
            event_id: eventId,
            key: '👍',
          },
        },
        { type: 'm.reaction' },
      );
      await waitFor('[data-test-tool-call-approval-answer="approve"]');
      assert
        .dom('[data-test-tool-call-approval-answer="approve"]')
        .includesText('👍');
      assert
        .dom(
          '[data-test-tool-call-id="held-read"] [data-test-tool-call-approval]',
        )
        .doesNotExist('the call no longer asks');
      assert.strictEqual(
        stub.results.length,
        0,
        'the host sends no result of its own',
      );
    } finally {
      stub.restore();
    }
  });

  test('a canceled result that cannot be sent shows the tool as failed, not spinning', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation({
      rejectSend: ({ status }) => status === 'canceled',
    });
    try {
      await stopWhileStreaming(roomId, 'canceled-send-fails', () =>
        click('[data-test-stop-generating]'),
      );
      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(stub.results[0]?.status, 'canceled');
      assert
        .dom('[data-test-tool-call-apply="failed"]')
        .exists('the tool offers Retry instead of a spinner');
    } finally {
      stub.restore();
    }
  });

  test('a tool already running when the user stops keeps its spinner until its result lands', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let toolService = getService('tool-service');
    // The tool is running: the drain leaves it alone, and so must the stop.
    toolService.currentlyExecutingToolRequestIds.add('already-running');
    try {
      let eventId = await stopWhileStreaming(roomId, 'already-running', () =>
        click('[data-test-stop-generating]'),
      );
      await waitFor('[data-test-tool-call-apply="applying"]');
      assert
        .dom('[data-test-tool-call-apply="canceled"]')
        .doesNotExist('a running tool is not shown as canceled');
      // The drain's pass over the answer leaves the running tool alone; let
      // it finish before the tool does, as it would in practice.
      await settled();

      toolService.currentlyExecutingToolRequestIds.delete('already-running');
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'already-running',
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: eventId,
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
      await waitFor('[data-test-tool-call-apply="applied"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-tool-call-apply="applied"]')
        .exists('its result still lands');
    } finally {
      toolService.currentlyExecutingToolRequestIds.delete('already-running');
    }
  });

  test('Stop is not offered for an answer that ended in an error', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'reading',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      errorMessage: 'The model stopped answering',
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'read-that-never-ran',
          name: 'readUrl',
          arguments: JSON.stringify({ url: 'https://example.com' }),
          executedBy: AI_BOT_EXECUTOR,
        },
      ],
    });
    await waitFor('[data-test-message-idx="0"]');
    await settled();
    assert
      .dom('[data-test-stop-generating]')
      .doesNotExist('the bot never reached its call, so nothing is running');
  });

  test('Stop is not offered for a tool whose result could not be sent', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation({ held: true });
    try {
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'checking correctness',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        ...checkCorrectnessCall('result-never-sent'),
      });
      await waitFor('[data-test-stop-generating]');
      getService('matrix-service').failedToolState.set(
        'result-never-sent',
        new Error('the result could not be sent'),
      );
      await settled();
      assert
        .dom('[data-test-stop-generating]')
        .doesNotExist('no result will ever come, so nothing is running');
    } finally {
      stub.restore();
    }
  });

  test("a stopped answer's tool stays stopped after the user writes again", async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation({ held: true });
    try {
      // As a replay after a reload: the answer, the stop, and the user's next
      // message are all in the room before the tool is validated.
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'checking correctness',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        ...checkCorrectnessCall('stopped-then-written'),
      });
      await waitUntil(() => stub.validating.has('stopped-then-written'), {
        timeout: 10000,
      });
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {},
        { type: APP_BOXEL_STOP_GENERATING_EVENT_TYPE },
      );
      simulateRemoteMessage(roomId, '@testuser:localhost', {
        body: 'never mind',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
      });
      let roomResource =
        getService('matrix-service').roomResources.get(roomId)!;
      await waitUntil(() => roomResource.messages.length === 2);
      assert.notOk(roomResource.stopState.inForce, 'the stop is lifted');
      stub.release();

      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        stub.results[0]?.status,
        'canceled',
        'the tool the user stopped never runs, lifted stop or not',
      );
    } finally {
      stub.restore();
    }
  });

  test('running one tool of a stopped answer by hand does not start its others', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let stub = stubToolValidation({ heldToolIds: ['left-over'] });
    try {
      let eventId = await stopWhileStreaming(
        roomId,
        'left-over',
        () => click('[data-test-stop-generating]'),
        {
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            ...patchPersonCall('run-by-hand')[APP_BOXEL_TOOL_REQUESTS_KEY],
            { id: 'left-over', name: 'checkCorrectness', arguments: '{}' },
          ],
          data: {
            context: { agentId: getService('matrix-service').agentId },
          },
        },
      );
      await waitUntil(() => stub.validating.has('left-over'), {
        timeout: 10000,
      });
      // The user runs the patch by hand, in another of their clients.
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'run-by-hand',
          resumesAssistant: true,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: eventId,
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
      let roomResource =
        getService('matrix-service').roomResources.get(roomId)!;
      await waitUntil(() => !roomResource.stopState.inForce);
      stub.release();

      await waitUntil(() => stub.results.length > 0, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        JSON.stringify(
          stub.results.map(({ toolCallId, status }) => ({
            toolCallId,
            status,
          })),
        ),
        JSON.stringify([{ toolCallId: 'left-over', status: 'canceled' }]),
        'the user asked for one call, not the rest',
      );
    } finally {
      stub.restore();
    }
  });

  test("a call's latest result and the room's last activity follow the timeline, not the order events arrived in", async function (assert) {
    let roomId = await renderAiAssistantPanel(`${testRealmURL}Person/fadhlan`);
    let now = Date.now();
    let eventId = simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        body: 'patching',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        ...patchPersonCall('retried-patch'),
      },
      { origin_server_ts: now },
    );
    let result = (key: 'failed' | 'applied', origin_server_ts: number) =>
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'retried-patch',
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key,
            event_id: eventId,
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE, origin_server_ts },
      );
    // The retry's success arrives first; the earlier failure is loaded from
    // history after it.
    result('applied', now + 2000);
    await waitFor('[data-test-tool-call-apply="applied"]');
    result('failed', now + 1000);
    await settled();

    assert
      .dom('[data-test-tool-call-apply="applied"]')
      .exists('the later result is the outcome, whenever it arrived');
    let roomResource = getService('matrix-service').roomResources.get(roomId)!;
    assert.strictEqual(
      roomResource.lastActiveTimestamp,
      now + 2000,
      'the room was last active at its newest event',
    );
  });

  // A tool that returns the target card itself (show-card, get-card, ...)
  // stores a snapshot of that card in the room. The snapshot carries the live
  // card's id, so the store must not adopt it: one instance per id means the
  // snapshot would replace the live instance and its autosave would write the
  // stale state back over the newer file.
  function simulateShowCardResult(
    roomId: string,
    snapshotFirstName: string,
    cardId = `${testRealmURL}Person/fadhlan`,
  ) {
    let snapshotUrl = 'mxc://mock-server/fadhlan-snapshot';
    let matrixService = getService('matrix-service');
    let originalDownload =
      matrixService.downloadCardFileDef.bind(matrixService);
    matrixService.downloadCardFileDef = async (serializedFile) => {
      if (serializedFile.url !== snapshotUrl) {
        return originalDownload(serializedFile);
      }
      return {
        data: {
          id: cardId,
          type: 'card',
          attributes: { firstName: snapshotFirstName },
          meta: {
            adoptsFrom: { module: `${testRealmURL}person`, name: 'Person' },
          },
        },
      } as unknown as LooseSingleCardDocument;
    };
    let commandRequestId = 'show-card-request-id';
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Showing the card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandRequestId,
          name: 'showCard',
          arguments: JSON.stringify({
            attributes: { cardId },
          }),
        },
      ],
    });
    simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
        commandRequestId,
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: 'bot-message-event-id',
        },
        data: {
          card: {
            url: snapshotUrl,
            sourceUrl: cardId,
            name: 'Fadhlan',
            contentType: 'application/vnd.card+json',
          },
        },
      },
      { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
    );
  }

  // The result card's resource re-runs whenever anything upstream of the
  // tool row changes, which in a busy room is nearly every event. A long room
  // must not download and deserialize every result again each time, and a
  // new result file must still replace the card.
  test('a tool result card is loaded once while other events arrive', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    // A card deleted since the call ran, so the result shows the room's copy
    let deletedCardId = `${testRealmURL}Person/deleted-since`;
    let matrixService = getService('matrix-service');
    let originalDownload =
      matrixService.downloadCardFileDef.bind(matrixService);
    let downloads: string[] = [];
    matrixService.downloadCardFileDef = async (serializedFile) => {
      let firstName = serializedFile.url.match(/result-(\w+)$/)?.[1];
      if (!firstName) {
        return originalDownload(serializedFile);
      }
      downloads.push(firstName);
      if (downloads.length === 1) {
        throw new Error('the first download fails');
      }
      return {
        data: {
          id: deletedCardId,
          type: 'card',
          attributes: { firstName },
          meta: {
            adoptsFrom: { module: `${testRealmURL}person`, name: 'Person' },
          },
        },
      } as unknown as LooseSingleCardDocument;
    };
    let store = getService('store');
    let originalAdd = store.addWithoutPersisting.bind(store);
    let deserializations: string[] = [];
    store.addWithoutPersisting = (async (
      ...args: Parameters<typeof originalAdd>
    ) => {
      let doc = args[0] as { data?: { attributes?: { firstName?: string } } };
      let firstName = doc?.data?.attributes?.firstName;
      if (firstName === 'First' || firstName === 'Second') {
        deserializations.push(firstName);
      }
      return originalAdd(...args);
    }) as typeof store.addWithoutPersisting;

    let commandRequestId = 'deleted-card-request-id';
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Showing the card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandRequestId,
          name: 'showCard',
          arguments: JSON.stringify({
            attributes: { cardId: deletedCardId },
          }),
        },
      ],
    });
    let postResult = (firstName: string) =>
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: 'bot-message-event-id',
          },
          data: {
            card: {
              url: `mxc://mock-server/result-${firstName}`,
              sourceUrl: deletedCardId,
              name: firstName,
              contentType: 'application/vnd.card+json',
            },
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
    postResult('First');
    await waitUntil(() => downloads.length === 1, {
      timeout: TOOL_RESULT_TIMEOUT_MS,
    });
    await settled();

    // the failed download is tried again on the next room event
    simulateRemoteMessage(roomId, '@testuser:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Another message in the same room',
      format: 'org.matrix.custom.html',
    });
    await waitForToolResult('[data-test-boxel-tool-call-result]');
    await settled();

    simulateRemoteMessage(roomId, '@testuser:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'A third message in the same room',
      format: 'org.matrix.custom.html',
    });
    await settled();
    let otherRoomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'another room',
    });
    simulateRemoteMessage(otherRoomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'A message in another room',
      format: 'org.matrix.custom.html',
    });
    await settled();

    assert.deepEqual(
      downloads,
      ['First', 'First'],
      'a failed download is tried once more, and a loaded result is not downloaded again',
    );
    assert.deepEqual(
      deserializations,
      ['First'],
      'the result card is deserialized once',
    );
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText('First', 'the tool result still shows its card');

    postResult('Second');
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-boxel-tool-call-result]')
          ?.textContent?.includes('Second'),
      { timeout: TOOL_RESULT_TIMEOUT_MS },
    );
    assert.deepEqual(
      deserializations,
      ['First', 'Second'],
      'a new result file loads its own card',
    );
  });

  // A result naming a saved card holds one store reference to the live card
  // for as long as it shows it, also across a new result file for the call.
  test('a tool result naming a saved card holds one reference to the live card', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let cardId = `${testRealmURL}Person/fadhlan`;
    let matrixService = getService('matrix-service');
    let originalDownload =
      matrixService.downloadCardFileDef.bind(matrixService);
    matrixService.downloadCardFileDef = async (serializedFile) => {
      let firstName = serializedFile.url.match(/snapshot-(\w+)$/)?.[1];
      if (!firstName) {
        return originalDownload(serializedFile);
      }
      return {
        data: {
          id: cardId,
          type: 'card',
          attributes: { firstName },
          meta: {
            adoptsFrom: { module: `${testRealmURL}person`, name: 'Person' },
          },
        },
      } as unknown as LooseSingleCardDocument;
    };
    let store = getService('store');
    let baseline = store.getReferenceCount(cardId);
    let originalAddReference = store.addReference.bind(store);
    let referencesAdded = 0;
    store.addReference = (...args: Parameters<typeof originalAddReference>) => {
      if (args[0] === cardId) {
        referencesAdded++;
      }
      return originalAddReference(...args);
    };

    let commandRequestId = 'saved-card-request-id';
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Showing the card',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandRequestId,
          name: 'showCard',
          arguments: JSON.stringify({ attributes: { cardId } }),
        },
      ],
    });
    let postResult = (firstName: string) =>
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: 'bot-message-event-id',
          },
          data: {
            card: {
              url: `mxc://mock-server/snapshot-${firstName}`,
              sourceUrl: cardId,
              name: firstName,
              contentType: 'application/vnd.card+json',
            },
          },
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );

    postResult('StaleOne');
    await waitForToolResult('[data-test-boxel-tool-call-result]');
    await settled();
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText('Fadhlan', 'the result shows the live card');
    assert.strictEqual(
      store.getReferenceCount(cardId),
      baseline + 1,
      'the result holds one reference to the live card',
    );

    postResult('StaleTwo');
    await waitUntil(() => referencesAdded === 2, {
      timeout: TOOL_RESULT_TIMEOUT_MS,
    });
    await settled();
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText('Fadhlan', 'the new result still shows the live card');
    assert.strictEqual(
      store.getReferenceCount(cardId),
      baseline + 1,
      'the new result file replaces the reference rather than adding one',
    );

    // A code change replaces every instance in the store; the result follows
    // the new one.
    store.refreshReferencesForCodeChange();
    await waitUntil(
      () => {
        let current = store.peek(cardId) as { firstName?: string } | undefined;
        return current?.firstName === 'Fadhlan';
      },
      { timeout: TOOL_RESULT_TIMEOUT_MS },
    );
    simulateRemoteMessage(roomId, '@testuser:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'A message after the code change',
      format: 'org.matrix.custom.html',
    });
    await settled();
    (store.peek(cardId) as unknown as { firstName: string }).firstName =
      'Fadhlan Edited';
    await settled();
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText(
        'Fadhlan Edited',
        "after a code change the result shows the store's current instance",
      );
  });

  test<TestContextWithSave>('rendering a tool result that snapshots a card already in the store leaves the live instance untouched', async function (assert) {
    let roomId = await renderAiAssistantPanel(`${testRealmURL}Person/fadhlan`);
    await waitFor('[data-test-person="Fadhlan"]');
    let savedFirstNames: string[] = [];
    this.onSave((_, json) => {
      if (typeof json === 'string') {
        throw new Error('expected JSON save data');
      }
      savedFirstNames.push(json.data.attributes?.firstName);
    });

    simulateShowCardResult(roomId, 'Stale');

    await waitForToolResult('[data-test-boxel-tool-call-result]');
    await settled();

    assert
      .dom('[data-test-person]')
      .hasText('Fadhlan', 'the card in the stack still shows the live data');
    let store = getService('store');
    let live = store.peek(`${testRealmURL}Person/fadhlan`) as
      | { firstName?: string }
      | undefined;
    assert.strictEqual(
      live?.firstName,
      'Fadhlan',
      'the resident instance keeps its live fields',
    );
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText('Fadhlan', 'the tool result renders the live card');
    assert.deepEqual(
      savedFirstNames,
      [],
      'rendering the tool result does not save anything',
    );

    // Mutating the resident instance must show up in the tool result, which
    // pins that the result renders the store's instance and not a copy, and
    // the autosave that follows must carry the live value, not the snapshot.
    live!.firstName = 'Fadhlan Updated';
    await settled();

    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText(
        'Fadhlan Updated',
        'the tool result follows the resident instance',
      );
    assert.deepEqual(
      savedFirstNames,
      ['Fadhlan Updated'],
      'the autosave writes the live value',
    );
  });

  test<TestContextWithSave>('rendering a tool result that snapshots a card not yet in the store loads the live card instead of the snapshot', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    this.onSave(() => {
      assert.ok(false, 'rendering a tool result must not trigger a save');
    });

    simulateShowCardResult(roomId, 'Stale');

    await waitForToolResult('[data-test-boxel-tool-call-result]');
    await settled();

    let store = getService('store');
    let live = store.peek(`${testRealmURL}Person/fadhlan`) as
      | { firstName?: string }
      | undefined;
    assert.strictEqual(
      live?.firstName,
      'Fadhlan',
      'the store holds the live card, not the room snapshot',
    );
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText('Fadhlan', 'the tool result renders the live card');
  });

  test<TestContextWithSave>('rendering a tool result whose live card no longer exists renders the snapshot without installing it under the card id', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    this.onSave(() => {
      assert.ok(false, 'rendering a tool result must not trigger a save');
    });
    let deletedId = `${testRealmURL}Person/deleted`;

    simulateShowCardResult(roomId, 'Snapshot', deletedId);

    await waitForToolResult('[data-test-boxel-tool-call-result]');
    await settled();

    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText(
        'Snapshot',
        'the tool result falls back to rendering the snapshot',
      );
    let store = getService('store');
    assert.false(
      isCardInstance(store.peek(deletedId)),
      'the snapshot is not installed in the store under the realm id',
    );
  });

  test('opening a fold of messages that each ran the same tool shows every call', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    // a reply holding nothing but one finished call to one tool
    let renameTo = (name: string) => {
      let requestId = `rename-${name}`;
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: '',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: requestId,
            name: 'patchCardInstance',
            arguments: JSON.stringify({
              description: `Rename to ${name}`,
              attributes: {
                cardId: `${testRealmURL}Person/fadhlan`,
                patch: { attributes: { firstName: name } },
              },
            }),
          },
        ],
      });
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: requestId,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: requestId,
          },
          data: {},
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
    };
    for (let name of ['Ada', 'Bea', 'Cy', 'Dee']) {
      renameTo(name);
    }

    await waitFor('[data-test-message-idx="3"] [data-test-tool-run-group="4"]');
    for (let index of [0, 1, 2]) {
      assert
        .dom(`[data-test-message-idx="${index}"]`)
        .doesNotExist(`the earlier message ${index} folds into the latest`);
    }
    assert
      .dom('[data-test-message-idx="3"] [data-test-pretui-tool-group-header]')
      .containsText('×4', 'the latest message reads as the whole run');

    await click(
      '[data-test-message-idx="3"] [data-test-pretui-tool-group-header]',
    );
    assert
      .dom(
        '[data-test-message-idx="3"] [data-test-tool-run-group] [data-test-tool-call-apply="applied"]',
      )
      .exists({ count: 4 }, 'opening the fold shows every call of the run');
    for (let name of ['Ada', 'Bea', 'Cy', 'Dee']) {
      assert
        .dom('[data-test-message-idx="3"] [data-test-tool-run-group]')
        .containsText(`to ${name}`, `the call renaming to ${name} shows`);
    }

    // the next call of the run folds the open group into a newer message
    renameTo('Eve');
    await waitFor('[data-test-message-idx="4"] [data-test-tool-run-group="5"]');
    assert
      .dom(
        '[data-test-message-idx="4"] [data-test-tool-run-group] [data-test-tool-call-apply="applied"]',
      )
      .exists({ count: 5 }, 'the fold stays open as the run grows');

    // closed, it stays closed when the next call of the run lands
    await click(
      '[data-test-message-idx="4"] [data-test-pretui-tool-group-header]',
    );
    renameTo('Fay');
    await waitFor('[data-test-message-idx="5"] [data-test-tool-run-group="6"]');
    assert
      .dom('[data-test-message-idx="5"] [data-test-pretui-tool-group-header]')
      .hasAttribute(
        'aria-expanded',
        'false',
        'the fold stays closed as the run grows',
      );
  });

  test('a run of two messages that each ran the same tool folds into one group', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    for (let name of ['Ada', 'Bea']) {
      let requestId = `rename-${name}`;
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: '',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: requestId,
            name: 'patchCardInstance',
            arguments: JSON.stringify({
              description: `Rename to ${name}`,
              attributes: {
                cardId: `${testRealmURL}Person/fadhlan`,
                patch: { attributes: { firstName: name } },
              },
            }),
          },
        ],
      });
      simulateRemoteMessage(
        roomId,
        '@aibot:localhost',
        {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: requestId,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
            event_id: requestId,
          },
          data: {},
        },
        { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
      );
    }

    await waitFor('[data-test-message-idx="1"] [data-test-tool-run-group="2"]');
    assert
      .dom('[data-test-message-idx="0"]')
      .doesNotExist('the earlier message folds into the latest');
    assert
      .dom('[data-test-message-idx="1"] [data-test-pretui-tool-group-header]')
      .containsText('×2', 'the latest message reads as both calls');

    await click(
      '[data-test-message-idx="1"] [data-test-pretui-tool-group-header]',
    );
    assert
      .dom(
        '[data-test-message-idx="1"] [data-test-tool-run-group] [data-test-tool-call-apply="applied"]',
      )
      .exists({ count: 2 }, 'opening the fold shows both calls');
  });

  // A tool call the bot already ran, and the result card it stored in the
  // room for it. With `inMedia`, the request is carried in Matrix media, as
  // an event over the size limit carries it.
  function simulateToolResult(
    roomId: string,
    {
      requestId,
      toolName,
      resultDoc,
      args = {},
      inMedia = false,
    }: {
      requestId: string;
      toolName: string;
      resultDoc: LooseSingleCardDocument;
      args?: Record<string, unknown>;
      inMedia?: boolean;
    },
  ) {
    let resultUrl = `mxc://mock-server/${requestId}-result`;
    let matrixService = getService('matrix-service');
    let originalDownload =
      matrixService.downloadCardFileDef.bind(matrixService);
    matrixService.downloadCardFileDef = async (serializedFile) => {
      if (serializedFile.url !== resultUrl) {
        return originalDownload(serializedFile);
      }
      return resultDoc;
    };
    let toolRequests = [
      { id: requestId, name: toolName, arguments: JSON.stringify(args) },
    ];
    let requestsField: Record<string, unknown> = {
      [APP_BOXEL_TOOL_REQUESTS_KEY]: toolRequests,
    };
    if (inMedia) {
      let requestsUrl = `mxc://mock-server/${requestId}-requests`;
      let mediaId = requestsUrl.slice('mxc://mock-server/'.length);
      let originalFetch =
        matrixService.fetchMatrixHostedFile.bind(matrixService);
      matrixService.fetchMatrixHostedFile = async (url) =>
        url.endsWith(`/${mediaId}`)
          ? new Response(JSON.stringify(toolRequests))
          : originalFetch(url);
      requestsField = {
        [APP_BOXEL_EXTERNAL_FIELDS_KEY]: {
          [APP_BOXEL_TOOL_REQUESTS_KEY]: requestsUrl,
        },
      };
    }
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: `Running ${toolName}`,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      ...requestsField,
    });
    simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
        commandRequestId: requestId,
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: 'bot-message-event-id',
        },
        data: {
          card: {
            url: resultUrl,
            sourceUrl: resultUrl,
            name: `${toolName} result`,
            contentType: 'application/vnd.card+json',
          },
        },
      },
      { type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE },
    );
  }

  function baseCommandResultDoc(
    name: string,
    attributes: Record<string, unknown>,
  ): LooseSingleCardDocument {
    return {
      data: {
        type: 'card',
        attributes,
        meta: { adoptsFrom: { module: rri('@cardstack/base/command'), name } },
      },
    };
  }

  test('a result card whose type has no view of its own stays out of the chat', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    simulateToolResult(roomId, {
      requestId: 'data-only-result',
      toolName: 'oneShotLLMRequest',
      resultDoc: baseCommandResultDoc('OneShotLLMRequestResult', {
        output: 'a reply for the model',
      }),
    });

    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await settled();

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists('the tool row shows the call as applied');
    assert
      .dom('[data-test-tool-result-container]')
      .doesNotExist('the data-only result card is not rendered');
  });

  test('a result card whose type has its own embedded view is shown', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    simulateToolResult(roomId, {
      requestId: 'patch-fields-result',
      toolName: 'patchFields',
      resultDoc: baseCommandResultDoc('PatchFieldsOutput', {
        success: true,
        updatedFields: ['firstName'],
        errors: {},
      }),
    });

    await waitForToolResult();
    assert
      .dom('[data-test-tool-result-header]')
      .containsText('patchFields', "the result's meta line names the call");
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText('Updated 1 field: firstName.');
  });

  test('a failed correctness check shows its failed state without a result card', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    simulateToolResult(roomId, {
      requestId: 'failed-correctness-check',
      toolName: 'checkCorrectness',
      resultDoc: baseCommandResultDoc('CorrectnessResultCard', {
        correct: false,
        errors: ['The card does not render'],
        warnings: [],
      }),
    });

    await waitFor(
      '[data-test-message-idx="0"] [data-test-tool-call-apply="applied-with-error"]',
    );
    assert
      .dom('[data-test-message-idx="0"] .room-message-tool.is-failed')
      .exists('the tool row shows the failed check');
    assert
      .dom('[data-test-tool-result-container]')
      .doesNotExist('the correctness result card is not rendered');
  });

  test('a check of several targets lists its errors and counts the rest', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let target = (n: number) => `${testRealmURL}Product/${n}`;

    simulateToolResult(roomId, {
      requestId: 'batched-correctness-check',
      toolName: 'checkCorrectness',
      args: {
        description: 'Check 3 cards and 1 file',
        attributes: {
          targets: [
            { type: 'file', ref: `${testRealmURL}product.gts` },
            { type: 'card', ref: target(1) },
            { type: 'card', ref: target(2) },
            { type: 'card', ref: target(3) },
          ],
        },
      },
      resultDoc: baseCommandResultDoc('CorrectnessResultCard', {
        correct: false,
        errors: [`${target(2)}: price must be a number`],
        warnings: [],
        targetResults: [
          {
            targetType: 'card',
            targetRef: target(2),
            errors: [`${target(2)}: price must be a number`],
            warnings: [],
          },
        ],
        checkedCount: 4,
        passedCount: 3,
      }),
    });

    await waitFor(
      '[data-test-message-idx="0"] [data-test-tool-call-apply="applied-with-error"]',
    );
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row-toggle]',
    );
    await waitFor('[data-test-message-idx="0"] [data-test-check-outcome]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-tool-row-title]')
      .hasText(
        'Checked 3 cards and 1 file · errors',
        'the row counts what it checked',
      );
    assert
      .dom('[data-test-message-idx="0"] [data-test-check-outcome]')
      .containsText(
        `${target(2)}: price must be a number`,
        'the error is listed',
      )
      .containsText(
        'No errors in the other 2 cards and 1 file',
        'the passing targets are counted',
      );
  });

  test('a check request carried in Matrix media is shown like an inline one', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let target = (n: number) => `${testRealmURL}Product/${n}`;

    simulateToolResult(roomId, {
      requestId: 'media-correctness-check',
      toolName: 'checkCorrectness',
      inMedia: true,
      args: {
        description: 'Check 2 cards',
        attributes: {
          targets: [
            { type: 'card', ref: target(1) },
            { type: 'card', ref: target(2) },
          ],
        },
      },
      resultDoc: baseCommandResultDoc('CorrectnessResultCard', {
        correct: true,
        errors: [],
        warnings: [],
        targetResults: [],
        checkedCount: 2,
        passedCount: 2,
      }),
    });

    await waitFor(
      '[data-test-message-idx="0"] [data-test-pretui-tool-row-title]',
    );
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-tool-row-title]')
      .containsText('Checked 2 cards', 'the request was read from media');
  });

  test('a view-visually result shows the image the assistant looked at', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    // Room media is served from the homeserver to the Matrix session only.
    let imageUrl = new URL(
      '/_matrix/client/v1/media/download/localhost/brand-guide-capture',
      ENV.matrixURL,
    ).href;
    let pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      ),
      (c) => c.charCodeAt(0),
    );
    mockMatrixUtils
      .getUploadedContents()
      .set(imageUrl, pngBytes.buffer as ArrayBuffer);

    simulateToolResult(roomId, {
      requestId: 'view-visually-result',
      toolName: 'view-visually',
      resultDoc: baseCommandResultDoc('ViewVisuallyResult', {
        sourceUrl: `${testRealmURL}brand-guide.html`,
        kind: 'file',
        format: 'isolated',
        attachedImages: [
          {
            name: 'brand-guide.html (isolated).png',
            url: imageUrl,
            contentType: 'image/png',
          },
        ],
      }),
    });

    await waitFor('[data-test-view-visually-image][src^="blob:"]');
    assert
      .dom('[data-test-view-visually-title]')
      .hasText('View of brand-guide.html');
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .containsText(`${testRealmURL}brand-guide.html`);
    let image = find('[data-test-view-visually-image]') as HTMLImageElement;
    await image.decode();
    assert.strictEqual(
      image.naturalWidth,
      1,
      'the image loads from the room media downloaded with the session',
    );
  });

  test('room media is loaded with the Matrix session only from the homeserver', async function (assert) {
    let matrixService = getService('matrix-service');
    let elsewhere =
      'https://elsewhere.example/_matrix/client/v1/media/download/x/y';
    assert.strictEqual(
      await matrixService.loadRoomMedia(elsewhere),
      elsewhere,
      'a URL on another origin comes back unchanged, without a download',
    );
    let realmFile = `${testRealmURL}brand-guide.png`;
    assert.strictEqual(
      await matrixService.loadRoomMedia(realmFile),
      realmFile,
      'a URL that is not room media comes back unchanged',
    );
    let homeserverApi = new URL('/_matrix/client/v3/sync', ENV.matrixURL).href;
    assert.strictEqual(
      await matrixService.loadRoomMedia(homeserverApi),
      homeserverApi,
      'a homeserver URL outside its media downloads comes back unchanged',
    );
  });

  test('a run-realm-code result lists the files it saved and the captures it took', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let captureUrl = new URL(
      '/_matrix/client/v1/media/download/localhost/run-capture',
      ENV.matrixURL,
    ).href;
    let pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      ),
      (c) => c.charCodeAt(0),
    );
    mockMatrixUtils
      .getUploadedContents()
      .set(captureUrl, pngBytes.buffer as ArrayBuffer);
    let savedFile = `${testRealmURL}brand-guide.html`;

    simulateToolResult(roomId, {
      requestId: 'run-realm-code-result',
      toolName: 'run-realm-code',
      resultDoc: baseCommandResultDoc('RunRealmCodeResult', {
        files: [{ fileUrl: savedFile, status: 'saved' }],
        scriptResult: 'done',
        captures: [
          {
            name: 'brand-guide.html (isolated).png',
            url: captureUrl,
            contentType: 'image/png',
          },
        ],
      }),
    });

    await waitFor('[data-test-realm-code-capture][src^="blob:"]');
    assert
      .dom(`[data-test-realm-code-file="${savedFile}"]`)
      .exists('the saved file is listed; its check says it was saved');
    assert
      .dom('[data-test-boxel-tool-call-result]')
      .doesNotContainText(
        'done',
        "the script's own result stays out of the chat",
      );
  });

  test("a file in a turn's changed files opens in code mode", async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let changedFile = `${testRealmURL}hello-world.gts`;

    simulateRemoteMessage(roomId, '@testuser:localhost', {
      body: 'Change the greeting',
      msgtype: 'm.text',
    });
    simulateToolResult(roomId, {
      requestId: 'run-realm-code-edit',
      toolName: 'run-realm-code',
      resultDoc: baseCommandResultDoc('RunRealmCodeResult', {
        files: [
          {
            fileUrl: changedFile,
            status: 'saved',
            diff: "-  greeting = 'Hello';\n+  greeting = 'Hi';",
          },
        ],
      }),
    });
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: 'Changed the greeting.',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
    });

    await waitFor('[data-test-pretui-turn-changes-file$="hello-world.gts"]');
    assert.strictEqual(
      operatorModeStateService.state.submode,
      Submodes.Interact,
      'the app starts in interact mode',
    );

    await click('[data-test-pretui-turn-changes-file$="hello-world.gts"]');

    await waitUntil(
      () => operatorModeStateService.state.submode === Submodes.Code,
    );
    assert.strictEqual(
      operatorModeStateService.state.codePath,
      rri(changedFile),
      'code mode opens on the changed file, not on the previous one',
    );
  });

  test('a run-realm-code result says why it could not show a card', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    simulateToolResult(roomId, {
      requestId: 'run-realm-code-not-shown',
      toolName: 'run-realm-code',
      resultDoc: baseCommandResultDoc('RunRealmCodeResult', {
        files: [],
        scriptResult: JSON.stringify({ show: 'images/red.png' }),
        captures: [],
        showError: 'The card was not shown. images/red.png is a file',
      }),
    });

    await waitFor('[data-test-realm-code-show-error]');
    assert
      .dom('[data-test-realm-code-show-error]')
      .containsText('The card was not shown', 'the reason is shown');
  });

  test('a run-realm-code result lists its UI moves, a failed one with why', async function (assert) {
    let roomId = await renderAiAssistantPanel();

    simulateToolResult(roomId, {
      requestId: 'run-realm-code-ui-actions',
      toolName: 'run-realm-code',
      resultDoc: baseCommandResultDoc('RunRealmCodeResult', {
        files: [],
        scriptResult: '',
        captures: [],
        uiActions: [
          {
            action: 'openFile',
            target: `${testRealmURL}pet.gts`,
            status: 'done',
          },
          {
            action: 'previewFormat',
            target: `${testRealmURL}Pet/mango (fitted)`,
            status: 'failed',
            detail: 'Card not found',
          },
        ],
      }),
    });

    await waitFor('[data-test-realm-code-ui-action="previewFormat"]');
    assert
      .dom('[data-test-realm-code-ui-action="openFile"]')
      .exists('a done UI move is said too, so the reader sees what moved');
    assert
      .dom('[data-test-realm-code-ui-action="previewFormat"]')
      .containsText('Card not found', 'a failed action says why');
  });

  test('a run-realm-code result lists the workspaces it created and deleted', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let created = 'http://test-realm/new-workspace/';
    let deleted = 'http://test-realm/old-workspace/';

    simulateToolResult(roomId, {
      requestId: 'run-realm-code-workspaces',
      toolName: 'run-realm-code',
      resultDoc: baseCommandResultDoc('RunRealmCodeResult', {
        files: [],
        scriptResult: '',
        captures: [],
        createdWorkspaces: [created],
        deletedWorkspaces: [deleted],
      }),
    });

    await waitFor('[data-test-realm-code-created-workspace]');
    assert
      .dom('[data-test-realm-code-created-workspace]')
      .containsText(created, 'the created workspace is listed');
    assert
      .dom('[data-test-realm-code-deleted-workspace]')
      .containsText(deleted, 'the deleted workspace is listed');
  });

  test('a run-realm-code result that wrote nothing and had no failure stays out of the chat', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    // The chat makes the result card asynchronously; wait for that card, so
    // the assertion below runs after the chat has decided whether to show it.
    let store = getService('store');
    let addWithoutPersisting = store.addWithoutPersisting.bind(store);
    let resultCardMade = new Promise<void>((resolve) => {
      store.addWithoutPersisting = (async (
        ...args: Parameters<typeof addWithoutPersisting>
      ) => {
        let card = await addWithoutPersisting(...args);
        resolve();
        return card;
      }) as typeof store.addWithoutPersisting;
    });

    simulateToolResult(roomId, {
      requestId: 'run-realm-code-read-only',
      toolName: 'run-realm-code',
      resultDoc: baseCommandResultDoc('RunRealmCodeResult', {
        files: [],
        scriptResult: JSON.stringify({ show: 'Pet/mango' }),
        captures: [
          {
            name: 'pet.gts (isolated).png',
            url: new URL(
              '/_matrix/client/v1/media/download/localhost/read-only-capture',
              ENV.matrixURL,
            ).href,
            contentType: 'image/png',
          },
        ],
        shownCard: `${testRealmURL}Pet/mango`,
        uiActions: [
          { action: 'switchSubmode', target: 'code', status: 'done' },
          {
            action: 'openFile',
            target: `${testRealmURL}pet.gts`,
            status: 'done',
          },
        ],
      }),
    });

    await resultCardMade;
    await settled();

    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists('the tool row shows the call as applied');
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-card-embed]')
      .doesNotExist(
        'a run that only read, captured, and opened things has no result card',
      );
  });
});

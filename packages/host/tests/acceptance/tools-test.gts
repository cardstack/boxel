import { on } from '@ember/modifier';
import { getOwner, setOwner } from '@ember/owner';
import {
  click,
  waitFor,
  findAll,
  waitUntil,
  settled,
  visit,
} from '@ember/test-helpers';

import { fillIn } from '@ember/test-helpers';

import * as cardAPI from '@cardstack/base/card-api';
import {
  CardDef,
  Component,
  contains,
  linksTo,
  linksToMany,
  field,
} from '@cardstack/base/card-api';
import { CardsGrid } from '@cardstack/base/cards-grid';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import { GridContainer } from '@cardstack/boxel-ui/components';

import {
  baseRealm,
  buildCommandFunctionName,
  buildCommandFunctionNameFromResolvedRef,
  Command,
  Deferred,
  localId,
  skillCardRef,
} from '@cardstack/runtime-common';

import { RUN_CHANNEL_GLOBAL } from '@cardstack/runtime-common/command-request-storage';
import {
  APP_BOXEL_TOOL_REQUESTS_KEY,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_REL_TYPE,
  APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
  APP_BOXEL_LLM_MODE,
} from '@cardstack/runtime-common/matrix-constants';

import { reportRunEnd } from '@cardstack/host/lib/run-channel';
import CreateAiAssistantRoomTool from '@cardstack/host/tools/create-ai-assistant-room';
import OpenAiAssistantRoomTool from '@cardstack/host/tools/open-ai-assistant-room';
import SaveCardTool from '@cardstack/host/tools/save-card';
import { SearchCardsByTypeAndTitleTool } from '@cardstack/host/tools/search-cards';
import SendAiAssistantMessageTool from '@cardstack/host/tools/send-ai-assistant-message';
import ShowCardTool from '@cardstack/host/tools/show-card';
import {
  waitForCompletedCommandRequest,
  waitForRealmState,
} from '@cardstack/host/tools/utils';
import ViewVisuallyTool from '@cardstack/host/tools/view-visually';

import {
  addSkillToAiAssistant,
  setupLocalIndexing,
  setupOnSave,
  testModuleRealm,
  testRealmURL,
  testRRI,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  setupAuthEndpoints,
  setupUserSubscription,
  waitForNewRoomSkillsLoaded,
  realmConfigCardJSON,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import {
  registerRealmServerRoute,
  unregisterRealmServerRoute,
} from '../helpers/realm-server-mock/routes';
import { setupApplicationTest } from '../helpers/setup';
import { suspendGlobalErrorHook } from '../helpers/uncaught-exceptions';

import type { SearchCardsByTypeAndTitleInput } from '@cardstack/base/command';
import type { Skill } from '@cardstack/base/skill';

let matrixRoomId = '';
let maybeBoomShouldBoom = true;
let linkEchoMessages: string[] = [];
// Runs inside the link-echo tools before they answer, for a test that needs to
// look at the store while a tool call is in progress.
let linkEchoProbe: ((input: CardDef) => void) | undefined;
let savedMeetingCardId: string | undefined;

module('Acceptance | Tools tests', function (hooks) {
  // The show-card tool as `Skill/card-editing` declares it.
  const showCardToolName = buildCommandFunctionNameFromResolvedRef({
    module: '@cardstack/boxel-host/commands/show-card',
    name: 'default',
  });
  // The view-visually tool as `Skill/seeing` declares it.
  const viewVisuallyToolName = buildCommandFunctionNameFromResolvedRef({
    module: '@cardstack/boxel-host/tools/view-visually',
    name: 'default',
  });

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
  });

  let {
    simulateRemoteMessage,
    getRoomIds,
    getRoomEvents,
    getRoomState,
    createAndJoinRoom,
  } = mockMatrixUtils;

  // The last result event the room holds for a tool call: a call that is
  // retried gets more than one, and the newest is its current status.
  function toolResultFor(roomId: string, toolCallId: string) {
    return getRoomEvents(roomId)
      .filter(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content.commandRequestId === toolCallId,
      )
      .pop();
  }

  // Names a tool call's result for an assertion message, so a failed
  // assertion says whether the call ended invalid or failed, and why.
  function describeToolResult(roomId: string, toolCallId: string) {
    let content = toolResultFor(roomId, toolCallId)?.content;
    return content
      ? `result is ${content['m.relates_to']?.key} (${content.failureReason ?? 'no failure reason'})`
      : 'no result event';
  }

  hooks.beforeEach(async function () {
    savedMeetingCardId = undefined;
    linkEchoMessages = [];
    linkEchoProbe = undefined;
    matrixRoomId = await createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
      @field favoriteTreat = contains(StringField);

      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.name;
        },
      });
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <h3 data-test-pet={{@model.name}}>
            <@fields.name />
          </h3>
        </template>
      };
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <GridContainer class='container'>
            <h2><@fields.cardTitle /></h2>
            <div>
              <div>Favorite Treat: <@fields.favoriteTreat /></div>
              <div data-test-editable-meta>
                {{#if @canEdit}}
                  <@fields.cardTitle />
                  is editable.
                {{else}}
                  <@fields.cardTitle />
                  is NOT editable.
                {{/if}}
              </div>
            </div>
          </GridContainer>
        </template>
      };
    }

    class ScheduleMeetingInput extends CardDef {
      @field topic = contains(StringField);
      @field participants = linksToMany(() => Person);
    }

    class Meeting extends CardDef {
      static displayName = 'Meeting';
      @field participants = linksToMany(() => Person);
      @field topic = contains(StringField);
    }

    class ScheduleMeetingCommand extends Command<typeof ScheduleMeetingInput> {
      static displayName = 'ScheduleMeetingCommand';
      static actionVerb = 'Schedule';

      async getInputType() {
        return ScheduleMeetingInput;
      }
      protected async run(input: ScheduleMeetingInput) {
        let meeting = new Meeting({
          topic: 'unset topic',
          participants: input.participants,
        });
        let saveCardCommand = new SaveCardTool(this.toolContext);
        let savedMeeting = await saveCardCommand.execute({
          card: meeting,
          realm: testRealmURL,
        });
        savedMeetingCardId = savedMeeting?.id;

        let createAIAssistantRoomCommand = new CreateAiAssistantRoomTool(
          this.toolContext,
        );
        let { roomId } = await createAIAssistantRoomCommand.execute({
          name: 'AI Assistant Room',
        });
        let sendAiAssistantMessageCommand = new SendAiAssistantMessageTool(
          this.toolContext,
        );
        let { eventId } = await sendAiAssistantMessageCommand.execute({
          roomId,
          prompt: `Change the topic of the meeting to "${input.topic}"`,
          attachedCards: [meeting],
        });

        await waitForCompletedCommandRequest(
          this.toolContext,
          roomId,
          (toolRequest) => toolRequest.name === 'patchCardInstance',
          { afterEventId: eventId },
        );

        await waitForRealmState(
          this.toolContext,
          testRealmURL,
          () => meeting.topic === input.topic,
        );

        let showCardCommand = new ShowCardTool(this.toolContext);
        await showCardCommand.execute({
          cardId: meeting.id,
        });

        return undefined;
      }
    }

    // A command from a realm that is a host tool in every way except where it
    // is loaded from: it subclasses view-visually and returns an uploaded
    // image the way that tool does, without capturing anything.
    class RealmViewerCommand extends ViewVisuallyTool {
      protected async run() {
        let { ViewVisuallyResult, AttachedImageField } =
          await this.loadToolModule();
        return new ViewVisuallyResult({
          sourceUrl: `${testRealmURL}Pet/mango`,
          kind: 'card',
          format: 'isolated',
          attachedImages: [
            new AttachedImageField({
              name: 'mango.png',
              sourceUrl: 'boxel-local://capture/mango.png',
              url: 'mxc://localhost/mango',
              contentType: 'image/png',
              contentSize: 68,
            }),
          ],
        });
      }
    }

    class MaybeBoomCommand extends Command<undefined, undefined> {
      static displayName = 'MaybeBoomCommand';
      static actionVerb = 'Boom?';
      async getInputType() {
        return undefined;
      }
      protected async run(): Promise<undefined> {
        if (maybeBoomShouldBoom) {
          throw new Error('Boom!');
        }
        return undefined;
      }
    }

    class SearchAndOpenCardCommand extends Command<
      typeof SearchCardsByTypeAndTitleInput,
      undefined
    > {
      static displayName = 'SearchAndOpenCardCommand';
      static actionVerb = 'Search';
      async getInputType() {
        return new SearchCardsByTypeAndTitleTool(
          this.toolContext,
        ).getInputType();
      }
      protected async run(
        input: SearchCardsByTypeAndTitleInput,
      ): Promise<undefined> {
        let searchCommand = new SearchCardsByTypeAndTitleTool(this.toolContext);
        let searchResult = await searchCommand.execute(input);
        if (searchResult.cardIds.length > 0) {
          let showCardCommand = new ShowCardTool(this.toolContext);
          await showCardCommand.execute({
            cardId: searchResult.cardIds[0],
          });
        }
        return undefined;
      }
    }

    class GreetingCard extends CardDef {
      static displayName = 'GreetingCard';
      @field message = contains(StringField);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-command-runner-greeting><@fields.message /></h2>
        </template>
      };
    }

    class HelloCommand extends Command<undefined, typeof GreetingCard> {
      static displayName = 'HelloCommand';
      async getInputType() {
        return undefined;
      }
      protected async run(): Promise<GreetingCard> {
        return new GreetingCard({ message: 'Hello from command runner' });
      }
    }

    // Reports through the run channel that its run's script finished, as the
    // automation tool does for a complete outcome.
    class ReportingCommand extends Command<undefined, typeof GreetingCard> {
      static displayName = 'ReportingCommand';
      async getInputType() {
        return undefined;
      }
      protected async run(): Promise<GreetingCard> {
        reportRunEnd(this, 'complete');
        return new GreetingCard({ message: 'Hello from command runner' });
      }
    }

    class Person extends CardDef {
      static displayName = 'Person';
      @field firstName = contains(StringField);
      @field lastName = contains(StringField);
      @field pet = linksTo(Pet);
      @field friends = linksToMany(Pet);
      @field firstLetterOfTheName = contains(StringField, {
        computeVia: function (this: Person) {
          if (!this.firstName) {
            return;
          }
          return this.firstName[0];
        },
      });
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Person) {
          return [this.firstName, this.lastName].filter(Boolean).join(' ');
        },
      });

      static isolated = class Isolated extends Component<typeof this> {
        runScheduleMeetingCommand = async () => {
          let toolContext = this.args.context?.toolContext;
          if (!toolContext) {
            console.error('No command context found');
            return;
          }
          let scheduleMeeting = new ScheduleMeetingCommand(toolContext);
          setOwner(scheduleMeeting, getOwner(this)!);
          await scheduleMeeting.execute({
            topic: 'Meeting with Hassan',
            participants: [this.args.model as Person],
          });
        };

        runOpenAiAssistantRoomCommand = async () => {
          let toolContext = this.args.context?.toolContext;
          if (!toolContext) {
            console.error('No command context found');
            return;
          }

          let openAiAssistantRoomCommand = new OpenAiAssistantRoomTool(
            toolContext,
          );
          await openAiAssistantRoomCommand.execute({
            roomId: getRoomIds().pop()!,
          });
        };

        runMaybeBoomCommandViaAiAssistant = async () => {
          let toolContext = this.args.context?.toolContext;
          if (!toolContext) {
            console.error('No command context found');
            return;
          }
          let createAIAssistantRoomCommand = new CreateAiAssistantRoomTool(
            toolContext,
          );
          let { roomId } = await createAIAssistantRoomCommand.execute({
            name: 'AI Assistant Room',
            enabledSkills: [
              (await getService('store').get(
                `${testRealmURL}Skill/useful-commands`,
              )) as Skill,
            ],
          });
          let sendAiAssistantMessageCommand = new SendAiAssistantMessageTool(
            toolContext,
          );
          await sendAiAssistantMessageCommand.execute({
            prompt: "Let's find out if it will boom",
            roomId,
          });
        };

        <template>
          <h2 data-test-person={{@model.firstName}}>
            <@fields.firstName />
          </h2>
          <p data-test-first-letter-of-the-name={{@model.firstLetterOfTheName}}>
            <@fields.firstLetterOfTheName />
          </p>
          Pet:
          <@fields.pet />
          Friends:
          <@fields.friends />
          <button
            {{on 'click' this.runScheduleMeetingCommand}}
            data-test-schedule-meeting-button
          >Schedule meeting</button>
          <button
            {{on 'click' this.runOpenAiAssistantRoomCommand}}
            data-test-open-ai-assistant-room-button
          >Open AI Assistant Room</button>
          <button
            {{on 'click' this.runMaybeBoomCommandViaAiAssistant}}
            data-test-maybe-boom-via-ai-assistant
          >Maybe Boom</button>
        </template>
      };
    }
    class LinkEchoInput extends CardDef {
      @field pet = linksTo(Pet);
      @field friends = linksToMany(Pet);
    }

    let echoLinks = (input: LinkEchoInput) => {
      linkEchoProbe?.(input);
      let petName = input.pet?.name ?? 'none';
      let friendNames = (input.friends ?? [])
        .map((friend) => friend.name)
        .join(', ');
      let message = `pet=${petName}; friends=${friendNames}`;
      linkEchoMessages.push(message);
      return new GreetingCard({ message });
    };

    class LinkEchoCommand extends Command<
      typeof LinkEchoInput,
      typeof GreetingCard
    > {
      static displayName = 'LinkEchoCommand';
      requireInputFields = ['pet'];
      async getInputType() {
        return LinkEchoInput;
      }
      protected async run(input: LinkEchoInput): Promise<GreetingCard> {
        return echoLinks(input);
      }
    }

    // Exported from no module, so `identifyCard` has no code ref for it and
    // the tool service builds the input from the class itself.
    class UnexportedLinkEchoInput extends CardDef {
      @field pet = linksTo(Pet);
      @field friends = linksToMany(Pet);
    }

    class UnexportedLinkEchoCommand extends Command<
      typeof UnexportedLinkEchoInput,
      typeof GreetingCard
    > {
      static displayName = 'UnexportedLinkEchoCommand';
      async getInputType() {
        return UnexportedLinkEchoInput;
      }
      protected async run(
        input: UnexportedLinkEchoInput,
      ): Promise<GreetingCard> {
        return echoLinks(input as unknown as LinkEchoInput);
      }
    }

    let mangoPet = new Pet({ name: 'Mango' });

    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'person.gts': { Person, Meeting },
        'pet.gts': { Pet },
        'Pet/ringo.json': new Pet({ name: 'Ringo' }),
        'AiCommandExample/london.json': {
          data: {
            type: 'card',
            attributes: {
              location: 'London',
            },
            meta: {
              adoptsFrom: {
                module: `${testModuleRealm}ai-command-example`,
                name: 'AiCommandExample',
              },
            },
          },
        },
        'Person/hassan.json': new Person({
          firstName: 'Hassan',
          lastName: 'Abdel-Rahman',
          pet: mangoPet,
          friends: [mangoPet],
        }),
        'Pet/mango.json': mangoPet,
        'Pet/vangogh.json': new Pet({ name: 'Van Gogh' }),
        'Person/fadhlan.json': new Person({
          firstName: 'Fadhlan',
          pet: mangoPet,
          friends: [mangoPet],
        }),
        'maybe-boom-command.ts': { default: MaybeBoomCommand },
        'realm-viewer-command.ts': { default: RealmViewerCommand },
        'command-runner-hello-command.ts': {
          GreetingCard,
          default: HelloCommand,
        },
        'command-runner-reporting-command.ts': {
          GreetingCard,
          default: ReportingCommand,
        },
        'link-echo-command.ts': {
          LinkEchoInput,
          default: LinkEchoCommand,
        },
        'unexported-link-echo-command.ts': {
          default: UnexportedLinkEchoCommand,
        },
        'search-and-open-card-command.ts': {
          default: SearchAndOpenCardCommand,
        },
        'Skill/useful-commands.json': {
          data: {
            type: 'card',
            attributes: {
              instructions:
                'Here are few commands you might find useful: * switch-submode: use this with "code" to go to code mode and "interact" to go to interact mode. * search-cards-by-type-and-title: search for cards by name or description.',
              commands: [
                {
                  codeRef: {
                    name: 'SearchCardsByTypeAndTitleTool',
                    module: '@cardstack/boxel-host/commands/search-cards',
                  },
                  requiresApproval: true,
                },
                {
                  codeRef: {
                    name: 'default',
                    module: '@cardstack/boxel-host/commands/switch-submode',
                  },
                  requiresApproval: true,
                },
                {
                  codeRef: {
                    name: 'default',
                    module: `/test/maybe-boom-command`,
                  },
                  requiresApproval: false,
                },
                {
                  codeRef: {
                    name: 'default',
                    module: '../search-and-open-card-command',
                  },
                  requiresApproval: true,
                },
              ],
              cardTitle: 'Useful Commands',
              cardDescription: null,
              cardThumbnailURL: null,
            },
            meta: {
              adoptsFrom: skillCardRef,
            },
          },
        },
        'Skill/link-echo.json': {
          data: {
            type: 'card',
            attributes: {
              instructions: 'Use link-echo to name the pets you are given.',
              commands: [
                {
                  codeRef: {
                    name: 'default',
                    module: '../link-echo-command',
                  },
                  requiresApproval: true,
                },
              ],
              cardTitle: 'Link echo',
              cardDescription: null,
              cardThumbnailURL: null,
            },
            meta: {
              adoptsFrom: skillCardRef,
            },
          },
        },
        'Skill/link-echo-unexported.json': {
          data: {
            type: 'card',
            attributes: {
              instructions: 'Use link-echo to name the pets you are given.',
              commands: [
                {
                  codeRef: {
                    name: 'default',
                    module: '../unexported-link-echo-command',
                  },
                  requiresApproval: true,
                },
              ],
              cardTitle: 'Link echo (unexported input)',
              cardDescription: null,
              cardThumbnailURL: null,
            },
            meta: {
              adoptsFrom: skillCardRef,
            },
          },
        },
        // The realm viewer without approval, so a request for it runs at once.
        'Skill/realm-seeing.json': {
          data: {
            type: 'card',
            attributes: {
              instructions: 'Use the realm viewer to look at a card.',
              commands: [
                {
                  codeRef: {
                    name: 'default',
                    module: '../realm-viewer-command',
                  },
                  requiresApproval: false,
                },
              ],
              cardTitle: 'Realm seeing',
              cardDescription: null,
              cardThumbnailURL: null,
            },
            meta: {
              adoptsFrom: skillCardRef,
            },
          },
        },
        // `view-visually` without approval, so a request for it runs at once.
        'Skill/seeing.json': {
          data: {
            type: 'card',
            attributes: {
              instructions: 'Use view-visually to look at a card.',
              commands: [
                {
                  codeRef: {
                    name: 'default',
                    module: '@cardstack/boxel-host/tools/view-visually',
                  },
                  requiresApproval: false,
                },
              ],
              cardTitle: 'Seeing',
              cardDescription: null,
              cardThumbnailURL: null,
            },
            meta: {
              adoptsFrom: skillCardRef,
            },
          },
        },
        // `show-card` without approval, for the auto-apply tests. A room's
        // default skill is the skills index, which declares no tools of its
        // own, so a test that applies a tool has to attach a skill carrying it.
        'Skill/card-editing.json': {
          data: {
            type: 'card',
            attributes: {
              instructions:
                'Use show-card to bring a card into view once you know its id.',
              commands: [
                {
                  codeRef: {
                    name: 'default',
                    module: '@cardstack/boxel-host/commands/show-card',
                  },
                  requiresApproval: false,
                },
              ],
              cardTitle: 'Card Editing',
              cardDescription: null,
              cardThumbnailURL: null,
            },
            meta: {
              adoptsFrom: skillCardRef,
            },
          },
        },
        'index.json': new CardsGrid(),
        'realm.json': realmConfigCardJSON({
          name: 'Test Workspace B',
          backgroundURL:
            '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
          iconURL: '/test-fixtures/realm-images/boxel-logo.png',
        }),
        // Markdown skills for the read-skill (pull model) execution tests.
        // Neither is enabled in any room; their tools only become callable
        // after a readRealmFile result event names them.
        'skills/read-tools/SKILL.md': [
          '---',
          'name: read-tools',
          'boxel:',
          '  kind: skill',
          '  tools:',
          '    - codeRef:',
          "        module: '@cardstack/boxel-host/commands/switch-submode'",
          '        name: default',
          '---',
          '# Read Tools',
          '',
          'Use switch-submode to move between interact and code modes.',
          '',
        ].join('\n'),
        'skills/decoy/SKILL.md': [
          '---',
          'name: decoy',
          'boxel:',
          '  kind: skill',
          '  tools:',
          '    - codeRef:',
          '        module: /test/maybe-boom-command',
          '        name: default',
          '---',
          '# Decoy',
          '',
          'Declares only maybe-boom.',
          '',
        ].join('\n'),
        'hi.txt': 'hi',
      },
    });
  });

  test('OpenAiAssistantRoomTool opens the AI assistant room', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Person/hassan`, format: 'isolated' }]],
    });

    await click('[data-test-schedule-meeting-button]');
    await click('[data-test-open-ai-assistant-room-button]');

    await waitFor('[data-room-settled]');
    await waitFor('[data-test-room-name="AI Assistant Room"]');

    assert
      .dom('[data-test-ai-message-content]')
      .includesText('Change the topic of the meeting to "Meeting with Hassan"');
  });

  module('command-runner', function () {
    function setCommandRunnerRequest(
      requestId: string,
      nonce: string,
      command: string,
      input: Record<string, unknown> | null,
    ) {
      window.localStorage.setItem(
        `boxel-command-request:${requestId}`,
        JSON.stringify({
          command,
          input,
          nonce,
          createdAt: Date.now(),
        }),
      );
    }

    test('route renders command result card', async function (assert) {
      let requestId = 'command-runner-test-success';
      let nonce = '1';
      setCommandRunnerRequest(
        requestId,
        nonce,
        `${testRealmURL}command-runner-hello-command/default`,
        null,
      );
      await visit(`/command-runner/${requestId}/${nonce}`);

      await waitFor('[data-prerender][data-prerender-status="ready"]');
      assert
        .dom('[data-test-command-runner-greeting]')
        .includesText('Hello from command runner');
    });

    test('a request delivered through the run channel runs, and the tool the route constructed reports how its run ended', async function (assert) {
      let channel = (
        globalThis as unknown as Record<
          string,
          {
            deliver(requestId: string, nonce: string, request: unknown): void;
            ended(requestId: string): string | null;
          }
        >
      )[RUN_CHANNEL_GLOBAL];
      let requestId = 'command-runner-test-delivered';
      let nonce = '11';
      channel.deliver(requestId, nonce, {
        command: `${testRealmURL}command-runner-reporting-command/default`,
        input: null,
        nonce,
        createdAt: Date.now(),
      });
      await visit(`/command-runner/${requestId}/${nonce}`);

      await waitFor('[data-prerender][data-prerender-status="ready"]');
      assert
        .dom('[data-test-command-runner-greeting]')
        .includesText('Hello from command runner');
      assert.strictEqual(
        channel.ended(requestId),
        'complete',
        "the route armed the tool it ran, so the tool's report counts",
      );
    });

    test("a stored request's tool is never armed, so its report says nothing", async function (assert) {
      let channel = (
        globalThis as unknown as Record<
          string,
          { ended(requestId: string): string | null }
        >
      )[RUN_CHANNEL_GLOBAL];
      let requestId = 'command-runner-test-stored-reporting';
      let nonce = '12';
      setCommandRunnerRequest(
        requestId,
        nonce,
        `${testRealmURL}command-runner-reporting-command/default`,
        null,
      );
      await visit(`/command-runner/${requestId}/${nonce}`);

      await waitFor('[data-prerender][data-prerender-status="ready"]');
      assert.strictEqual(channel.ended(requestId), null);
    });

    test('route captures command runtime error', async function (assert) {
      maybeBoomShouldBoom = true;
      let requestId = 'command-runner-test-error';
      let nonce = '2';
      setCommandRunnerRequest(
        requestId,
        nonce,
        `${testRealmURL}maybe-boom-command/default`,
        null,
      );
      await visit(`/command-runner/${requestId}/${nonce}`);

      await waitFor('[data-prerender][data-prerender-status="error"]');
      assert.dom('[data-prerender-error]').includesText('Boom!');
      assert.dom('[data-test-command-runner-greeting]').doesNotExist();
    });

    test('resolves linksTo and linksToMany inputs specified by card id', async function (assert) {
      let requestId = 'command-runner-test-linksto';
      let nonce = '3';
      setCommandRunnerRequest(
        requestId,
        nonce,
        `${testRealmURL}link-echo-command/default`,
        {
          pet: `${testRealmURL}Pet/ringo`,
          friends: [`${testRealmURL}Pet/mango`, `${testRealmURL}Pet/vangogh`],
        },
      );
      await visit(`/command-runner/${requestId}/${nonce}`);

      await waitFor('[data-prerender][data-prerender-status="ready"]');
      assert
        .dom('[data-test-command-runner-greeting]')
        .includesText('pet=Ringo');
      assert
        .dom('[data-test-command-runner-greeting]')
        .includesText('friends=Mango, Van Gogh');
    });

    test('captures an error when a linksTo input id cannot be resolved', async function (assert) {
      let requestId = 'command-runner-test-linksto-missing';
      let nonce = '4';
      setCommandRunnerRequest(
        requestId,
        nonce,
        `${testRealmURL}link-echo-command/default`,
        { pet: `${testRealmURL}Pet/does-not-exist` },
      );
      await visit(`/command-runner/${requestId}/${nonce}`);

      await waitFor('[data-prerender][data-prerender-status="error"]');
      assert.dom('[data-prerender-error]').includesText('Pet/does-not-exist');
      assert.dom('[data-test-command-runner-greeting]').doesNotExist();
    });
  });

  test('SaveCardTool returns the saved card with its id set', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    const testCard = `${testRealmURL}Person/hassan`;
    await click('[data-test-boxel-filter-list-button="All Cards"]');
    await click(
      `[data-test-stack-card="${testRealmURL}index"] [data-test-cards-grid-item="${testCard}"] .field-component-card`,
    );
    await click('[data-test-schedule-meeting-button]');
    await waitUntil(() => savedMeetingCardId !== undefined);
    assert.ok(savedMeetingCardId, 'SaveCardTool returned the saved card');
    assert.true(
      savedMeetingCardId!.startsWith(testRealmURL),
      'saved card id is a URL within the test realm',
    );
  });

  test('a scripted command can create a card, update it and show it', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
    });
    const testCard = `${testRealmURL}Person/hassan`;

    await click('[data-test-boxel-filter-list-button="All Cards"]');
    await click(
      `[data-test-stack-card="${testRealmURL}index"] [data-test-cards-grid-item="${testCard}"] .field-component-card`,
    );
    await click('[data-test-schedule-meeting-button]');
    await waitUntil(() => getRoomIds().length > 0);
    let roomId = getRoomIds().pop()!;
    let message = (await waitUntil(() => {
      let roomEvents = getRoomEvents(roomId);
      for (let i = roomEvents.length - 1; i >= 0; i--) {
        let event = roomEvents[i];
        if (event.content.msgtype === APP_BOXEL_MESSAGE_MSGTYPE) {
          return event;
        }
      }
      return undefined;
    }))!;
    let boxelMessageData = JSON.parse(message.content.data);
    let meetingCardEventId = boxelMessageData.attachedCards[0];
    let meetingCardId = meetingCardEventId.sourceUrl;

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          name: 'patchCardInstance',
          id: '794c52f1-b444-47bd-8b2c-5d03ba7ef042',
          arguments: JSON.stringify({
            description:
              'Change the topic of the meeting to "Meeting with Hassan"',
            attributes: {
              cardId: meetingCardId,
              patch: {
                attributes: {
                  topic: 'Meeting with Hassan',
                },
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

    // Open the panel and explicitly enter the room we sent messages to. The
    // bare data-test-open-ai-assistant click defers room selection to
    // enterRoomInitially, which prefers a persisted roomId from sessionStorage
    // and otherwise picks aiSessionRooms[0]. The beforeEach createAndJoinRoom
    // also marks aibot as a member (mock createRoom auto-invites), so both
    // rooms qualify — and a stale sessionStorage entry from a prior test
    // (e.g. OpenAiAssistantRoomTool racing schedule-meeting and persisting
    // the beforeEach room) can land us in the wrong one. Be explicit instead.
    await click('[data-test-open-ai-assistant]');
    getService('ai-assistant-panel-service').enterRoom(roomId);
    await waitFor(`[data-room-id="${roomId}"][data-room-settled]`);

    // Wait for the apply button to appear before clicking. If it never shows
    // up, dump enough state to diagnose: which room is rendered (vs which one
    // we sent messages to), what the matrix-service / panel-service state is,
    // what the roomResource's matrixRoom looks like, and the full server-side
    // event list. Past flakes have shown the apply button missing because
    // processRoomTask returned early on a memberIds-without-aiBot read, and
    // never re-ran because _events alone didn't change after _roomState was
    // populated.
    let applySelector =
      '[data-test-message-idx="1"] [data-test-tool-call-apply]';
    try {
      await waitFor(applySelector, { timeout: 10_000 });
    } catch (err) {
      let messageIdxs = findAll('[data-test-message-idx]').map((el) =>
        el.getAttribute('data-test-message-idx'),
      );
      let applyButtons = findAll('[data-test-tool-call-apply]').map((el) =>
        el.getAttribute('data-test-tool-call-apply'),
      );
      let roomElements = findAll('[data-room-id]').map((el) => ({
        roomId: el.getAttribute('data-room-id'),
        settled: el.getAttribute('data-room-settled'),
        roomName: el.getAttribute('data-test-room-name'),
      }));
      let sessionPreparation = findAll(
        '[data-test-session-preparation]',
      ).length;
      let matrixService = getService('matrix-service') as any;
      let aiAssistantPanelService = getService(
        'ai-assistant-panel-service',
      ) as any;
      let roomResource = matrixService.roomResources?.get?.(roomId);
      let renderedRoomResource = matrixService.roomResources?.get?.(
        matrixService.currentRoomId,
      );
      // Coerce every field to a JSON-native type up front (string/boolean/
      // number/array). JSON.stringify silently drops Sets/Maps to "{}", which
      // would throw away the diagnostic if a service field's underlying type
      // ever changes.
      let serviceState = {
        currentRoomId: String(matrixService.currentRoomId ?? ''),
        isLoadingTimeline: Boolean(matrixService.isLoadingTimeline),
        isPreparingSession: Boolean(aiAssistantPanelService.isPreparingSession),
        loadingRooms: Boolean(aiAssistantPanelService.loadingRooms),
        aiSessionRoomIds: (aiAssistantPanelService.aiSessionRooms ?? []).map(
          (r: any) => String(r.roomId ?? ''),
        ),
      };
      let resourceState = (label: string, r: any) => ({
        label,
        present: Boolean(r),
        roomId: String(r?.roomId ?? ''),
        hasMatrixRoom: Boolean(r?.matrixRoom),
        memberIds: Array.isArray(r?.matrixRoom?.memberIds)
          ? r.matrixRoom.memberIds.map((m: any) => String(m))
          : [],
        hasRoomState: Boolean(r?.matrixRoom?.hasRoomState),
        eventsCount: Number(r?.matrixRoom?.events?.length ?? 0),
        messagesCount: Number(r?.messages?.length ?? 0),
        isProcessing: Boolean(r?.isProcessing),
      });
      let roomEventsSummary = getRoomEvents(roomId).map((e) => ({
        eventId: e.event_id,
        type: e.type,
        sender: e.sender,
        stateKey: (e as any).state_key,
        msgtype: (e.content as any)?.msgtype,
        hasCommandRequests: Array.isArray(
          (e.content as any)?.[APP_BOXEL_TOOL_REQUESTS_KEY],
        ),
      }));
      console.error(
        '[scripted-command-test] apply button never rendered. Diagnostic:',
        JSON.stringify(
          {
            testRoomId: roomId,
            renderedRoomElements: roomElements,
            renderedMessageIdxs: messageIdxs,
            renderedApplyButtonStates: applyButtons,
            sessionPreparationElements: sessionPreparation,
            serviceState,
            resourceForTestRoom: resourceState(
              'roomResources.get(testRoomId)',
              roomResource,
            ),
            resourceForCurrentRoom: resourceState(
              'roomResources.get(currentRoomId)',
              renderedRoomResource,
            ),
            roomEvents: roomEventsSummary,
          },
          null,
          2,
        ),
      );
      throw err;
    }
    await click(
      '[data-test-message-idx="1"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitUntil(
      () => findAll('[data-test-operator-mode-stack]').length === 2,
    );

    assert.dom('[data-test-operator-mode-stack]').exists({ count: 2 });

    assert
      .dom(
        '[data-test-operator-mode-stack="1"] [data-test-stack-card-index="0"]',
      )
      .includesText('Meeting with Hassan');
  });

  test('a host command added from a skill can be executed when clicked on', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    await addSkillToAiAssistant(`${testRealmURL}Skill/useful-commands`);

    // simulate message
    let roomId = getRoomIds().pop()!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'abc123',
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'Switching to code submode',
            attributes: {
              submode: 'code',
            },
          }),
        },
      ],
    });
    // Wait for message to render and for command processing drain to complete
    // before clicking apply. The drain acquires a test waiter that blocks settled(),
    // and running it concurrently with the heavy switch-to-code-mode command
    // can exceed CI's browser_disconnect_timeout.
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-tool-row-title]')
      .containsText('Switching to code submode');

    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );

    // check we're in code mode
    await waitFor('[data-test-submode-switcher=code]', { timeout: 5000 });
    assert.dom('[data-test-submode-switcher=code]').exists();

    // verify that command result event was created correctly
    await waitUntil(
      () =>
        getRoomIds().length > 0 &&
        getRoomEvents(roomId).find(
          (m) =>
            m.content.msgtype === APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
        ),
      {
        timeout: 5000,
        timeoutMessage: 'timed out waiting for command result event',
      },
    );
    let message = getRoomEvents(roomId).find(
      (m) => m.content.msgtype === APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
    )!;
    assert.strictEqual(
      message.content.msgtype,
      APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
    );
    assert.strictEqual(
      message.content['m.relates_to']?.rel_type,
      APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );
    assert.strictEqual(message.content['m.relates_to']?.key, 'applied');
    assert.strictEqual(message.content.commandRequestId, 'abc123');
  });

  test('a userland command added from a skill can be executed when clicked on', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    await addSkillToAiAssistant(`${testRealmURL}Skill/useful-commands`);
    // simulate message
    let roomId = getRoomIds().pop()!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '29e8addb-197b-4d6d-b0a9-547959bf7c96',
          name: buildCommandFunctionName(
            {
              module: testRRI('search-and-open-card-command'),
              name: 'default',
            },
            undefined,
            getService('network').virtualNetwork,
          ),
          arguments: JSON.stringify({
            description: 'Finding and opening Hassan card',
            attributes: {
              cardTitle: 'Hassan',
            },
          }),
        },
      ],
    });
    // Click on the apply button
    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-tool-row-title]')
      .containsText('Finding and opening Hassan card');
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
      )
      .containsText('Search');
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    assert
      .dom(
        '[data-test-operator-mode-stack="1"] [data-test-stack-card-index="0"]',
      )
      .includesText('Person - Hassan Abdel-Rahman');

    // verify that command result event was created correctly
    await waitUntil(() => getRoomIds().length > 0);
    let message = getRoomEvents(roomId).pop()!;
    assert.strictEqual(
      message.content.msgtype,
      APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
    );
    assert.strictEqual(
      message.content['m.relates_to']?.rel_type,
      APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );
    assert.strictEqual(message.content['m.relates_to']?.key, 'applied');
    assert.strictEqual(
      message.content.commandRequestId,
      '29e8addb-197b-4d6d-b0a9-547959bf7c96',
    );
  });

  // Simulates the result event the bot publishes after reading a skill via
  // readRealmFile: the discovered tool definitions ride `data.discoveredTools`
  // tagged with the declaring skill's URL.
  function simulateSkillReadResult(
    roomId: string,
    sourceSkillUrl: string,
    functionName: string,
  ) {
    simulateRemoteMessage(
      roomId,
      '@aibot:localhost',
      {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
        commandRequestId: 'read-1',
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: 'earlier-bot-message',
        },
        data: {
          attachedFiles: [],
          discoveredTools: [
            {
              sourceSkillUrl,
              codeRef: {
                module: '@cardstack/boxel-host/commands/switch-submode',
                name: 'default',
              },
              functionName,
              requiresApproval: true,
              definition: {
                type: 'function',
                function: {
                  name: functionName,
                  description: 'Switch between interact and code submodes',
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

  test('a tool from a skill read via readRealmFile executes after approval', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    let roomId = getRoomIds().pop()!;
    // The skill is never enabled in the room; the model learned about its
    // tool from an earlier readRealmFile result event.
    simulateSkillReadResult(
      roomId,
      `${testRealmURL}skills/read-tools/SKILL.md`,
      'switch-submode_dd88',
    );
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'call-1',
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'Switching to code submode',
            attributes: { submode: 'code' },
          }),
        },
      ],
    });
    await settled();

    // The skill's frontmatter has no requiresApproval on the tool, so
    // approval is required: the request renders an Apply button and nothing
    // auto-runs.
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply]')
      .exists('the verified read-skill tool offers approval, not auto-run');

    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitFor('[data-test-submode-switcher=code]', { timeout: 5000 });
    assert.dom('[data-test-submode-switcher=code]').exists();

    await waitUntil(
      () =>
        getRoomEvents(roomId).find(
          (m) =>
            m.content.msgtype ===
              APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE &&
            m.content.commandRequestId === 'call-1',
        ),
      {
        timeout: 5000,
        timeoutMessage: 'timed out waiting for command result event',
      },
    );
    let message = getRoomEvents(roomId).find(
      (m) =>
        m.content.msgtype === APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE &&
        m.content.commandRequestId === 'call-1',
    )!;
    assert.strictEqual(message.content['m.relates_to']?.key, 'applied');
  });

  test('a discovered-tool annotation naming a skill that does not declare the tool is rejected', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    let roomId = getRoomIds().pop()!;
    // The annotation names the decoy skill, which declares only maybe-boom —
    // re-deriving from the decoy's indexed frontmatter finds no
    // switch-submode, so the codeRef asserted by the event never executes.
    simulateSkillReadResult(
      roomId,
      `${testRealmURL}skills/decoy/SKILL.md`,
      'switch-submode_dd88',
    );
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'call-forged',
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'Switching to code submode',
            attributes: { submode: 'code' },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="invalid"]')
      .exists('the tool call is invalid');
    assert
      .dom('[data-test-boxel-alert="warning"]')
      .containsText('No command for the name "switch-submode_dd88" was found');
    assert
      .dom('[data-test-submode-switcher=code]')
      .doesNotExist('the forged tool call never executed');

    let message = toolResultFor(roomId, 'call-forged')!;
    assert.strictEqual(
      message.content.msgtype,
      APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
    );
    assert.strictEqual(message.content['m.relates_to']?.key, 'invalid');
  });

  test('rendering a command request without a description fallsback to attributes.description', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    await addSkillToAiAssistant(`${testRealmURL}Skill/useful-commands`);
    // simulate message
    let roomId = getRoomIds().pop()!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '29e8addb-197b-4d6d-b0a9-547959bf7c96',
          name: buildCommandFunctionName(
            {
              module: testRRI('search-and-open-card-command'),
              name: 'default',
            },
            undefined,
            getService('network').virtualNetwork,
          ),
          arguments: JSON.stringify({
            attributes: {
              description: 'Finding and opening Hassan card',
              title: 'Hassan',
            },
          }),
        },
      ],
    });
    // Click on the apply button
    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-tool-row-title]')
      .containsText('Finding and opening Hassan card');
  });

  test('command description is visible while tool call is preparing', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    await addSkillToAiAssistant(`${testRealmURL}Skill/useful-commands`);

    let roomId = getRoomIds().pop()!;
    let description = 'Switching to code submode during preparation';
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: false,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'preparing-command-id',
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description,
            attributes: {
              submode: 'code',
            },
          }),
        },
      ],
    });

    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-pretui-tool-row-title]')
      .containsText(description);
    assert
      .dom(
        '[data-test-message-idx="0"] [data-test-pretui-tool-row][data-state="streaming"]',
      )
      .exists('a preparing call reads as streaming in its row');
  });

  test('ShowCard command added from a skill, can be automatically executed when agentId matches', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    let roomId = getRoomIds().pop()!;
    // ShowCard command is part of default CardEditing skill
    // Need to create a new room so this new room will include skills card
    await waitFor('[data-test-message-field]');
    await fillIn(
      '[data-test-message-field]',
      'Test message to enable new session button',
    );
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');

    // simulate message
    roomId = getRoomIds().pop()!;
    // The room's skills load asynchronously through the room resource's
    // processRoomTask. If we dispatch the bot message before that finishes,
    // message-builder can't match the request to a known codeRef and the
    // command resolves as invalid ("No command for the name X was found")
    // instead of being auto-applied.
    await addSkillToAiAssistant(`${testRealmURL}Skill/card-editing`);
    await waitForNewRoomSkillsLoaded(roomId);
    let toolCallId = '1554f297-e9f2-43fe-8b95-55b29251444d';
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Show the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: toolCallId,
          name: showCardToolName,
          arguments: JSON.stringify({
            description:
              'Displaying the card with the Latin word for milkweed in the title.',
            attributes: {
              cardId: `${testRealmURL}Person/hassan`,
              cardInfo: { name: 'Asclepias' },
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
    // Note: you don't have to click on apply button, because command on Skill
    // has requireApproval set to false.
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists(describeToolResult(roomId, toolCallId));

    assert.dom('[data-test-tool-call-id]').doesNotHaveClass('is-failed');

    // check we're in interact mode
    assert.dom('[data-test-submode-switcher=interact]').exists();

    // verify that the card is opened
    assert
      .dom(
        '[data-test-operator-mode-stack="1"] [data-test-stack-card-index="0"]',
      )
      .includesText('Person - Hassan Abdel-Rahman');

    // verify that command result event was created correctly
    await waitUntil(() => getRoomIds().length > 0);
    let message = toolResultFor(roomId, toolCallId)!;
    assert.strictEqual(
      message.content.msgtype,
      APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
    );
    assert.strictEqual(
      message.content['m.relates_to']?.rel_type,
      APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );
    assert.strictEqual(message.content['m.relates_to']?.key, 'applied');
    assert.strictEqual(
      message.content.commandRequestId,
      '1554f297-e9f2-43fe-8b95-55b29251444d',
    );
  });

  test('a view-visually result attaches the capture to the tool result event for the model', async function (assert) {
    // A 1×1 PNG stands in for the capture the realm server would draw.
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    registerRealmServerRoute({
      path: '/_capture',
      handler: async () =>
        new Response(
          JSON.stringify({
            data: {
              type: 'capture-result',
              attributes: {
                status: 'ready',
                base64: png,
                width: 1,
                height: 1,
                contentType: 'image/png',
              },
            },
          }),
          {
            status: 201,
            headers: { 'Content-Type': 'application/vnd.api+json' },
          },
        ),
    });
    try {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        aiAssistantOpen: true,
      });
      await waitFor('[data-test-message-field]');
      await fillIn('[data-test-message-field]', 'Start a session');
      await click('[data-test-send-message-btn]');
      await click('[data-test-create-room-btn]');
      let roomId = getRoomIds().pop()!;
      await addSkillToAiAssistant(`${testRealmURL}Skill/seeing`);
      await waitForNewRoomSkillsLoaded(roomId);

      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'Looking at the card',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: 'view-visually-handoff',
            name: viewVisuallyToolName,
            arguments: JSON.stringify({
              description: 'Look at the card',
              attributes: { url: `${testRealmURL}Person/hassan` },
            }),
          },
        ],
        data: {
          context: { agentId: getService('matrix-service').agentId },
        },
      });
      await settled();
      assert
        .dom(
          '[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]',
        )
        .exists(describeToolResult(roomId, 'view-visually-handoff'));

      let result = getRoomEvents(roomId)
        .filter(
          (event) =>
            event.content['m.relates_to']?.rel_type ===
              APP_BOXEL_TOOL_RESULT_REL_TYPE &&
            event.content.commandRequestId === 'view-visually-handoff',
        )
        .pop()!;
      assert.strictEqual(result.content['m.relates_to']?.key, 'applied');
      let attachedFiles = JSON.parse(result.content.data).attachedFiles;
      assert.strictEqual(attachedFiles.length, 1, 'one image is attached');
      assert.strictEqual(attachedFiles[0].contentType, 'image/png');
      assert.ok(attachedFiles[0].url, 'the image names its uploaded media');
      assert.strictEqual(
        typeof attachedFiles[0].contentSize,
        'number',
        'the image records its size, which the prompt needs to send it',
      );
    } finally {
      unregisterRealmServerRoute('/_capture');
    }
  });

  test('a command loaded from a realm attaches nothing to its tool result, even one built on a host tool', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      aiAssistantOpen: true,
    });
    await waitFor('[data-test-message-field]');
    await fillIn('[data-test-message-field]', 'Start a session');
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');
    let roomId = getRoomIds().pop()!;
    await addSkillToAiAssistant(`${testRealmURL}Skill/realm-seeing`);
    await waitForNewRoomSkillsLoaded(roomId);

    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Looking at the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'realm-viewer-request',
          name: buildCommandFunctionName(
            { module: testRRI('realm-viewer-command'), name: 'default' },
            undefined,
            getService('network').virtualNetwork,
          ),
          arguments: JSON.stringify({
            description: 'Look at the card',
            attributes: { url: `${testRealmURL}Pet/mango` },
          }),
        },
      ],
      data: {
        context: { agentId: getService('matrix-service').agentId },
      },
    });
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists(describeToolResult(roomId, 'realm-viewer-request'));

    let result = getRoomEvents(roomId)
      .filter(
        (event) =>
          event.content['m.relates_to']?.rel_type ===
            APP_BOXEL_TOOL_RESULT_REL_TYPE &&
          event.content.commandRequestId === 'realm-viewer-request',
      )
      .pop()!;
    assert.strictEqual(result.content['m.relates_to']?.key, 'applied');
    let data = JSON.parse(result.content.data);
    assert.deepEqual(
      data.attachedFiles,
      [],
      'the image its result names is not attached for the model',
    );
  });

  test('ShowCard command added from a skill, is not automatically executed when agentId does not match', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    let roomId = getRoomIds().pop()!;
    // ShowCard command is part of default CardEditing skill
    // Need to create a new room so this new room will include skills card
    await waitFor('[data-test-message-field]');
    await fillIn(
      '[data-test-message-field]',
      'Test message to enable new session button',
    );
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');

    // simulate message
    roomId = getRoomIds().pop()!;
    // Same skill-load race as the sister "agentId matches" test — wait for
    // the attached skill's tools so the request resolves to a known codeRef
    // before the simulated bot message arrives.
    await addSkillToAiAssistant(`${testRealmURL}Skill/card-editing`);
    await waitForNewRoomSkillsLoaded(roomId);
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Show the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '1554f297-e9f2-43fe-8b95-55b29251444d',
          name: showCardToolName,
          arguments: JSON.stringify({
            description:
              'Displaying the card with the Latin word for milkweed in the title.',
            attributes: {
              id: `${testRealmURL}Person/hassan`,
              title: 'Asclepias',
            },
          }),
        },
      ],
      data: {
        context: {
          agentId: 'some-other-agent-id',
        },
      },
    });
    // settled() holds through the tool drain, so a command the drain had run
    // anyway would have switched the submode by now.
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="ready"]')
      .exists();

    assert.dom('[data-test-tool-call-id]').doesNotHaveClass('is-failed');
    assert.dom('[data-test-submode-switcher=interact]').exists();
  });

  test('multiple commands can be requested in a single aibot message', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    await addSkillToAiAssistant(`${testRealmURL}Skill/useful-commands`);

    // simulate message
    let roomId = getRoomIds().pop()!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Checking the current UI state and searching for cards',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'a4237eca-b73e-4256-bf3a-45849fa07d02',
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({ attributes: { submode: 'code' } }),
        },
        {
          id: '2b48526b-d599-4789-a47b-dff349948c37',
          name: 'search-cards-by-type-and-title_dd88',
          arguments: JSON.stringify({
            attributes: {
              query: 'test',
            },
          }),
        },
      ],
    });
    await waitFor('[data-test-message-idx="0"]');
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-id]')
      .exists({ count: 2 }, 'each requested call has its row');
  });

  test('LLM mode event controls auto-apply of switch-submode command with timestamp checking', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });

    await waitFor(`[data-room-settled]`);

    await addSkillToAiAssistant(`${testRealmURL}Skill/useful-commands`);
    await click('[data-test-skill-menu]');
    await click(
      '[data-test-skill-menu] [data-test-pill-menu-header] [data-test-pill-menu-button]',
    );

    // Default should be 'ask'
    assert
      .dom(
        '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="ask"]',
      )
      .isChecked();

    // Simulate a switch-submode command message from the bot (requires approval)
    let commandId = 'switch-submode-cmd-1';
    simulateRemoteMessage(matrixRoomId, '@aibot:localhost', {
      body: 'Switch to code mode',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandId,
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'switch to code mode',
            attributes: { submode: 'code' },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    // settled() holds through the tool drain and any run it starts, so once
    // it returns, a command the drain had auto-applied would show as applied.
    await settled();
    // In 'ask' mode, the apply button should be visible and not auto-applied
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="ready"]')
      .exists('Apply button is shown in ask mode');
    assert
      .dom('[data-test-tool-call-apply="applied"]')
      .doesNotExist('Command is not auto-applied in ask mode');

    // Switch to 'act' mode
    await click(
      '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="act"]',
    );
    assert
      .dom(
        '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="act"]',
      )
      .isChecked();
    let llmModeState = getRoomState(matrixRoomId, APP_BOXEL_LLM_MODE, '');
    assert.strictEqual(llmModeState?.mode, 'act', 'LLM mode updates to act');

    // Simulate another switch-submode command message from the bot
    let commandId2 = 'switch-submode-cmd-2';
    simulateRemoteMessage(matrixRoomId, '@aibot:localhost', {
      body: 'Switch to interact mode',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandId2,
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'switch to interact mode',
            attributes: { submode: 'interact' },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    await settled();
    assert
      .dom('[data-test-message-idx="1"] [data-test-tool-call-apply="applied"]')
      .exists(
        `Command is auto-applied in act mode: ${describeToolResult(matrixRoomId, commandId2)}`,
      );

    // Now test that commands sent BEFORE switching to act mode are NOT auto-applied
    // Switch back to 'ask' mode
    await click(
      '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="ask"]',
    );
    assert
      .dom(
        '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="ask"]',
      )
      .isChecked();

    // Simulate a command message from the bot (this should NOT be auto-applied)
    let commandId3 = 'switch-submode-cmd-3';
    simulateRemoteMessage(matrixRoomId, '@aibot:localhost', {
      body: 'Switch to code mode again',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandId3,
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'switch to code mode',
            attributes: { submode: 'code' },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    await settled();
    // In 'ask' mode, the apply button should be visible and not auto-applied
    assert
      .dom('[data-test-message-idx="2"] [data-test-tool-call-apply="ready"]')
      .exists('Apply button is shown in ask mode');
    assert
      .dom('[data-test-message-idx="2"] [data-test-tool-call-apply="applied"]')
      .doesNotExist('Command is not auto-applied in ask mode');

    // Now switch to 'act' mode again - the previous command should still NOT
    // be auto-applied. The click settles, which includes the mode event's
    // round trip and any tool drain it causes.
    await click(
      '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="act"]',
    );
    assert
      .dom(
        '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="act"]',
      )
      .isChecked();

    // The command from message idx 2 should still not be auto-applied because it was sent before act mode
    assert
      .dom('[data-test-message-idx="2"] [data-test-tool-call-apply="ready"]')
      .exists('Apply button is still shown for command sent before act mode');
    assert
      .dom('[data-test-message-idx="2"] [data-test-tool-call-apply="applied"]')
      .doesNotExist('Command sent before act mode is not auto-applied');

    // Simulate a new command message from the bot AFTER switching to act mode
    let commandId4 = 'switch-submode-cmd-4';
    simulateRemoteMessage(matrixRoomId, '@aibot:localhost', {
      body: 'Switch to interact mode again',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: commandId4,
          name: 'switch-submode_dd88',
          arguments: JSON.stringify({
            description: 'switch to interact mode',
            attributes: { submode: 'interact' },
          }),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });

    await settled();
    assert
      .dom('[data-test-message-idx="3"] [data-test-tool-call-apply="applied"]')
      .exists(
        `New command sent after act mode is auto-applied: ${describeToolResult(matrixRoomId, commandId4)}`,
      );
  });

  test('command request with invalid name gets an "invalid" result', async function (assert) {
    await visitOperatorMode({
      aiAssistantOpen: true,
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
    });

    await waitFor('[data-test-message-field]');
    await fillIn(
      '[data-test-message-field]',
      'Test message to enable new session button',
    );
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');

    // simulate message
    let roomId = getRoomIds().pop()!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Show the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '1554f297-e9f2-43fe-8b95-55b29251444d',
          name: 'no-such-command',
          arguments: JSON.stringify({
            description:
              'Displaying the card with the Latin word for milkweed in the title.',
            attributes: {
              id: `${testRealmURL}Person/hassan`,
              title: 'Asclepias',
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
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="invalid"]')
      .exists('the tool call is invalid');
    assert
      .dom('[data-test-boxel-alert="warning"]')
      .containsText('No command for the name "no-such-command" was found');

    assert.dom('[data-test-tool-call-id]').doesNotHaveClass('is-failed');

    // verify that command result event was created correctly
    let message = toolResultFor(
      roomId,
      '1554f297-e9f2-43fe-8b95-55b29251444d',
    )!;
    assert.strictEqual(
      message.content.msgtype,
      APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
    );
    assert.strictEqual(
      message.content['m.relates_to']?.rel_type,
      APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );
    assert.strictEqual(message.content['m.relates_to']?.key, 'invalid');
    assert.strictEqual(
      message.content.failureReason,
      'No command for the name "no-such-command" was found',
    );
    assert.strictEqual(
      message.content.commandRequestId,
      '1554f297-e9f2-43fe-8b95-55b29251444d',
    );
  });

  test('a tool request without the description label still validates and runs', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    await waitFor('[data-test-message-field]');
    await fillIn(
      '[data-test-message-field]',
      'Test message to enable new session button',
    );
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');

    let roomId = getRoomIds().pop()!;
    await addSkillToAiAssistant(`${testRealmURL}Skill/card-editing`);
    await waitForNewRoomSkillsLoaded(roomId);
    // `description` is only the label the pill shows; a model that leaves it
    // out has still sent everything the command needs.
    let toolCallId = 'no-description-request';
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Show the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: toolCallId,
          name: showCardToolName,
          arguments: JSON.stringify({
            attributes: {
              cardId: `${testRealmURL}Person/hassan`,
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
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists(describeToolResult(roomId, toolCallId));
    assert.dom('[data-test-boxel-alert="warning"]').doesNotExist();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-code-block]')
      .containsText(
        'Showed card',
        'the row title falls back to the tool name, settled',
      );

    let message = toolResultFor(roomId, toolCallId)!;
    assert.strictEqual(message.content['m.relates_to']?.key, 'applied');
    assert.strictEqual(message.content.commandRequestId, toolCallId);
  });

  async function requestShowCardWith(
    toolCallId: string,
    args: Record<string, unknown>,
  ) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      aiAssistantOpen: true,
    });
    await waitFor('[data-test-message-field]');
    await fillIn(
      '[data-test-message-field]',
      'Test message to enable new session button',
    );
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');

    let roomId = getRoomIds().pop()!;
    await addSkillToAiAssistant(`${testRealmURL}Skill/card-editing`);
    await waitForNewRoomSkillsLoaded(roomId);
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Show the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: toolCallId,
          name: showCardToolName,
          arguments: JSON.stringify(args),
        },
      ],
      data: {
        context: {
          agentId: getService('matrix-service').agentId,
        },
      },
    });
    await settled();
    return roomId;
  }

  test('a tool request with an input field beside attributes runs as if it were inside', async function (assert) {
    let toolCallId = 'stray-attribute-request';
    let roomId = await requestShowCardWith(toolCallId, {
      description: 'Showing Hassan',
      attributes: { format: 'isolated' },
      cardId: `${testRealmURL}Person/hassan`,
    });
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="applied"]')
      .exists(describeToolResult(roomId, toolCallId));
    assert.dom('[data-test-boxel-alert="warning"]').doesNotExist();
    assert
      .dom(`[data-test-stack-card="${testRealmURL}Person/hassan"]`)
      .exists('the card named beside attributes is shown');

    let message = toolResultFor(roomId, toolCallId)!;
    assert.strictEqual(message.content['m.relates_to']?.key, 'applied');
  });

  test('a tool request refused for extra top-level keys names each key', async function (assert) {
    let toolCallId = 'extra-keys-request';
    // `cardId` is given in both places, so it is not moved: which value the
    // model meant is unknown. `format` belongs inside attributes, and
    // `realmUrl` is no input of the tool.
    let roomId = await requestShowCardWith(toolCallId, {
      description: 'Showing Hassan',
      attributes: { cardId: `${testRealmURL}Person/hassan` },
      cardId: `${testRealmURL}Person/fadhlan`,
      format: 'isolated',
      realmUrl: testRealmURL,
    });
    let expected = `Command "${showCardToolName}" validation failed: data must NOT have additional properties ('cardId': also given inside attributes, send it only there, 'format': move it into attributes, 'realmUrl')`;
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="invalid"]')
      .exists('the tool call is invalid');
    assert.dom('[data-test-boxel-alert="warning"]').containsText(expected);

    let message = toolResultFor(roomId, toolCallId)!;
    assert.strictEqual(message.content['m.relates_to']?.key, 'invalid');
    assert.strictEqual(message.content.failureReason, expected);
  });

  test('command request with arguments that do not match the json schema gets an "invalid" result', async function (assert) {
    await visitOperatorMode({
      aiAssistantOpen: true,
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
    });

    await waitFor('[data-test-message-field]');
    await fillIn(
      '[data-test-message-field]',
      'Test message to enable new session button',
    );
    await click('[data-test-send-message-btn]');
    await click('[data-test-create-room-btn]');

    // simulate message
    let roomId = getRoomIds().pop()!;
    // The JSON-schema validation failure we're asserting only runs once
    // message-builder has resolved the request to its codeRef via the room's
    // loaded skills. Without this wait we sometimes hit the upstream "No
    // command for the name X was found" branch instead.
    await addSkillToAiAssistant(`${testRealmURL}Skill/card-editing`);
    await waitForNewRoomSkillsLoaded(roomId);
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'Show the card',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: '1554f297-e9f2-43fe-8b95-55b29251444d',
          name: showCardToolName,
          arguments: JSON.stringify({
            description:
              'Displaying the card with the Latin word for milkweed in the title.',
            attributes: {
              title: 'Asclepias',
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
    await settled();
    assert
      .dom('[data-test-message-idx="0"] [data-test-tool-call-apply="invalid"]')
      .exists('the tool call is invalid');
    // The CI flake mode for this test is that the warning reads "No command
    // for the name X was found" (skill not yet loaded) instead of the
    // expected JSON-schema validation message. Log enough state to
    // distinguish the skill-load race from a genuine validation regression
    // before the qunit-dom assertion records the failure.
    let expectedValidationText = `Command "${showCardToolName}" validation failed: data/attributes must have required property 'cardId'`;
    let warningText =
      document
        .querySelector('[data-test-boxel-alert="warning"]')
        ?.textContent?.trim() ?? '';
    if (!warningText.includes(expectedValidationText)) {
      let roomData = getService('matrix-service').getRoomData(roomId);
      let roomResource = getService('matrix-service').roomResources.get(roomId);
      console.error(
        '[commands-test/json-schema-validation] warning text mismatch. Diagnostic:',
        JSON.stringify(
          {
            roomId,
            warningText,
            enabledSkillCards:
              roomData?.skillsConfig?.enabledSkillCards?.map(
                (f) => f.sourceUrl,
              ) ?? null,
            roomResourceCommandCount: roomResource?.tools?.length ?? null,
          },
          null,
          2,
        ),
      );
    }
    assert
      .dom('[data-test-boxel-alert="warning"]')
      .containsText(expectedValidationText);

    assert.dom('[data-test-tool-call-id]').doesNotHaveClass('is-failed');

    // verify that command result event was created correctly
    let message = toolResultFor(
      roomId,
      '1554f297-e9f2-43fe-8b95-55b29251444d',
    )!;
    assert.strictEqual(
      message.content.msgtype,
      APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
    );
    assert.strictEqual(
      message.content['m.relates_to']?.rel_type,
      APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );
    assert.strictEqual(message.content['m.relates_to']?.key, 'invalid');
    assert.strictEqual(message.content.failureReason, expectedValidationText);
    assert.strictEqual(
      message.content.commandRequestId,
      '1554f297-e9f2-43fe-8b95-55b29251444d',
    );
  });

  // A tool call names its linked inputs as bare links. The pets it links to are
  // not opened anywhere in the session, so the store does not hold them when
  // the call's input is built.
  async function requestLinkEcho(
    relationships: Record<string, unknown> | undefined,
    {
      tool = 'link-echo',
    }: { tool?: 'link-echo' | 'unexported-link-echo' } = {},
  ): Promise<string> {
    let skill =
      tool === 'link-echo' ? 'Skill/link-echo' : 'Skill/link-echo-unexported';
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}${skill}`,
            format: 'isolated',
          },
        ],
      ],
      aiAssistantOpen: true,
    });
    await waitFor('[data-room-settled]');
    await addSkillToAiAssistant(`${testRealmURL}${skill}`);
    let roomId = getRoomIds().pop()!;
    simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: '',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: [
        {
          id: 'link-echo-request',
          name: buildCommandFunctionName(
            { module: testRRI(`${tool}-command`), name: 'default' },
            undefined,
            getService('network').virtualNetwork,
          ),
          arguments: JSON.stringify({
            description: 'Naming the pets',
            attributes: {},
            relationships,
          }),
        },
      ],
    });
    await waitFor('[data-test-message-idx="0"] [data-test-tool-call-apply]');
    await settled();
    return roomId;
  }

  function linkEchoResult(roomId: string) {
    return getRoomEvents(roomId).find(
      (event) =>
        event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        event.content.commandRequestId === 'link-echo-request',
    );
  }

  async function applyLinkEcho(roomId: string) {
    await click(
      '[data-test-message-idx="0"] [data-test-pretui-tool-gate-action="apply"]',
    );
    await waitUntil(() => linkEchoResult(roomId), {
      timeout: 5000,
      timeoutMessage: 'timed out waiting for the link-echo result',
    });
    return linkEchoResult(roomId)!;
  }

  const allPets = {
    pet: { links: { self: `${testRealmURL}Pet/ringo` } },
    friends: [
      { links: { self: `${testRealmURL}Pet/mango` } },
      { links: { self: `${testRealmURL}Pet/vangogh` } },
    ],
  };

  test('a tool runs with the linked inputs it was given once they load', async function (assert) {
    let roomId = await requestLinkEcho(allPets);
    let store = getService('store');
    let petIds = ['ringo', 'mango', 'vangogh'].map(
      (name) => `${testRealmURL}Pet/${name}`,
    );
    for (let id of petIds) {
      assert.strictEqual(
        store.peek(id),
        undefined,
        `${id} is not in the store before the tool runs`,
      );
    }
    // Two sweeps evict a card nothing holds, so the pets stay in the store
    // only if the tool call holds its input, and through it the pets.
    let duringRun: { inputId: string; references: number; resident: boolean[] };
    linkEchoProbe = (input) => {
      (store as any).store.sweep(cardAPI);
      (store as any).store.sweep(cardAPI);
      let inputId = input[localId];
      duringRun = {
        inputId,
        references: store.getReferenceCount(inputId),
        resident: petIds.map((id) => store.peek(id) !== undefined),
      };
    };

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'applied');
    assert.deepEqual(linkEchoMessages, ['pet=Ringo; friends=Mango, Van Gogh']);
    assert.strictEqual(
      duringRun!.references,
      1,
      'the call holds its input while the tool runs',
    );
    assert.deepEqual(
      duringRun!.resident,
      [true, true, true],
      'the linked pets survive garbage collection while the tool runs',
    );
    await waitUntil(() => store.getReferenceCount(duringRun!.inputId) === 0, {
      timeoutMessage: 'the call did not release its input',
    });
  });

  test('a tool waits only on its own linked inputs, not on other loads in the store', async function (assert) {
    let roomId = await requestLinkEcho(allPets);
    let unrelatedLoad = new Deferred<void>();
    getService('store').trackLoad(unrelatedLoad.promise);
    try {
      let result = await applyLinkEcho(roomId);
      assert.strictEqual(result.content['m.relates_to']?.key, 'applied');
      assert.deepEqual(linkEchoMessages, [
        'pet=Ringo; friends=Mango, Van Gogh',
      ]);
    } finally {
      unrelatedLoad.fulfill();
    }
  });

  test('a tool whose linked input is already in the store runs with it', async function (assert) {
    let store = getService('store');
    await store.get(`${testRealmURL}Pet/ringo`);
    let roomId = await requestLinkEcho({
      pet: { links: { self: `${testRealmURL}Pet/ringo` } },
    });

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'applied');
    assert.deepEqual(linkEchoMessages, ['pet=Ringo; friends=']);
  });

  test('a linked input that does not exist makes the call invalid, naming the field and the card', async function (assert) {
    let missing = `${testRealmURL}Pet/does-not-exist`;
    let roomId = await requestLinkEcho({
      pet: { links: { self: missing } },
    });

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'invalid');
    assert.true(
      result.content.failureReason.startsWith(
        `Could not load pet "${missing}" (not-found`,
      ),
      `failure names the field and the card, got: ${result.content.failureReason}`,
    );
    assert.deepEqual(linkEchoMessages, [], 'the tool did not run');
  });

  test('one missing card in a plural linked input makes the call invalid, naming only that card', async function (assert) {
    let missing = `${testRealmURL}Pet/does-not-exist`;
    let roomId = await requestLinkEcho({
      pet: { links: { self: `${testRealmURL}Pet/ringo` } },
      friends: [
        { links: { self: `${testRealmURL}Pet/mango` } },
        { links: { self: missing } },
      ],
    });

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'invalid');
    assert.true(
      result.content.failureReason.startsWith(
        `Could not load friends "${missing}" (not-found`,
      ),
      `failure names the missing card, got: ${result.content.failureReason}`,
    );
    assert.false(
      result.content.failureReason.includes('Pet/mango'),
      'the card that loaded is not named',
    );
    assert.deepEqual(linkEchoMessages, [], 'the tool did not run');
  });

  test('a call that leaves out a required linked input is invalid', async function (assert) {
    let roomId = await requestLinkEcho(undefined);

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'invalid');
    assert.true(
      result.content.failureReason.startsWith('Missing pet'),
      `failure names the missing field, got: ${result.content.failureReason}`,
    );
    assert.deepEqual(linkEchoMessages, [], 'the tool did not run');
  });

  test('a call that gives a required linked input an empty link is invalid', async function (assert) {
    let roomId = await requestLinkEcho({ pet: { links: { self: '' } } });

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'invalid');
    assert.true(
      result.content.failureReason.startsWith('Missing pet'),
      `failure names the missing field, got: ${result.content.failureReason}`,
    );
    assert.deepEqual(linkEchoMessages, [], 'the tool did not run');
  });

  test('a tool whose input class is not exported runs with its linked inputs once they load', async function (assert) {
    let roomId = await requestLinkEcho(allPets, {
      tool: 'unexported-link-echo',
    });

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'applied');
    assert.deepEqual(linkEchoMessages, ['pet=Ringo; friends=Mango, Van Gogh']);
  });

  test('a tool whose input class is not exported reports a linked input that does not exist', async function (assert) {
    let missing = `${testRealmURL}Pet/does-not-exist`;
    let roomId = await requestLinkEcho(
      { pet: { links: { self: missing } } },
      { tool: 'unexported-link-echo' },
    );

    let result = await applyLinkEcho(roomId);

    assert.strictEqual(result.content['m.relates_to']?.key, 'invalid');
    assert.true(
      result.content.failureReason.startsWith(
        `Could not load pet "${missing}" (not-found`,
      ),
      `failure names the field and the card, got: ${result.content.failureReason}`,
    );
    assert.deepEqual(linkEchoMessages, [], 'the tool did not run');
  });

  module('suspending global error hook', (hooks) => {
    suspendGlobalErrorHook(hooks);

    test('a command that errors when executing allows retry', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/hassan`,
              format: 'isolated',
            },
          ],
        ],
      });

      await click('[data-test-maybe-boom-via-ai-assistant]');
      await waitUntil(() => getRoomIds().length > 0);

      await click('[data-test-open-ai-assistant-room-button]');
      let roomId = getRoomIds().pop()!;
      maybeBoomShouldBoom = true;
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'Will it boom?',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: '2dd27b90-b473-403c-a5ae-399a29af7d62',
            name: 'maybe-boom-command_4b30',
            arguments: JSON.stringify({
              description: 'Maybe it will boom',
              attributes: {},
            }),
          },
        ],
        data: {
          context: {
            agentId: getService('matrix-service').agentId,
          },
        },
      });

      await settled();
      // The failure is reported to the room so the bot can react and other
      // sessions' spinners clear.
      let failedResultEvents = await getRoomEvents(roomId).filter(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content['m.relates_to']?.key === 'failed',
      );
      assert.strictEqual(
        failedResultEvents.length,
        1,
        'failed command result event dispatched',
      );
      let appliedResultEvents = await getRoomEvents(roomId).filter(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content['m.relates_to']?.key === 'applied',
      );
      assert.strictEqual(
        appliedResultEvents.length,
        0,
        'no applied command result event dispatched',
      );
      maybeBoomShouldBoom = false;
      await click('[data-test-alert-action-button="Retry"]');
      appliedResultEvents = await getRoomEvents(roomId).filter(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content['m.relates_to']?.key === 'applied',
      );
      assert.strictEqual(
        appliedResultEvents.length,
        1,
        'applied command result event was dispatched after retry',
      );
      assert.dom('[data-test-tool-call-apply="applied"]').exists();
    });
  });
});

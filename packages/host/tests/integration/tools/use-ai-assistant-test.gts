import { getOwner } from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { skillCardRef } from '@cardstack/runtime-common';
import {
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_LLM_MODE,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
  DEFAULT_FALLBACK_MODELS,
} from '@cardstack/runtime-common/matrix-constants';

import RealmService from '@cardstack/host/services/realm';
import type ToolService from '@cardstack/host/services/tool-service';
import UseAiAssistantTool from '@cardstack/host/tools/ai-assistant';
import CreateAiAssistantRoomTool from '@cardstack/host/tools/create-ai-assistant-room';
import OpenAiAssistantRoomTool from '@cardstack/host/tools/open-ai-assistant-room';
import SetActiveLLMTool from '@cardstack/host/tools/set-active-llm';
import UpdateRoomSkillsTool from '@cardstack/host/tools/update-room-skills';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  testRealmInfo,
  setupRealmCacheTeardown,
  skillsIndexId,
  withCachedRealmSetup,
} from '../../helpers';

import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

import type { CardDef } from '@cardstack/base/card-api';
import type { Skill } from '@cardstack/base/skill';

let toolService: ToolService;

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }
}

module('Integration | tools | ai-assistant', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  let { createAndJoinRoom, getRoomEvents, getRoomState, getRoomIds } =
    mockMatrixUtils;

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
  });

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'empty1.json': {
            data: {
              attributes: {
                cardTitle: 'Empty Card 1',
                cardDescription: 'This is an empty card.',
              },
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/card-api',
                  name: 'CardDef',
                },
              },
            },
          },
          'empty2.json': {
            data: {
              attributes: {
                cardTitle: 'Empty Card 2',
                cardDescription: 'This is an empty card.',
              },
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/card-api',
                  name: 'CardDef',
                },
              },
            },
          },
          'file1.gts': 'This is file 1 content',
          'file2.gts': 'This is file 2 content',
          'skill1.json': {
            data: {
              type: 'card',
              attributes: {
                instructions: 'Here is the one thing you need to know.',
                commands: [],
                cardTitle: 'Skill1',
                cardDescription: null,
                cardThumbnailURL: null,
              },
              meta: {
                adoptsFrom: skillCardRef,
              },
            },
          },
          'skill2.json': {
            data: {
              type: 'card',
              attributes: {
                instructions: 'Here is the two thing you need to know.',
                commands: [],
                cardTitle: 'Skill2',
                cardDescription: null,
                cardThumbnailURL: null,
              },
              meta: {
                adoptsFrom: skillCardRef,
              },
            },
          },
        },
      }),
    );
    toolService = getService('tool-service');
  });

  test('creates a new room when no roomId is provided', async function (assert) {
    let initialRoomCount = Object.keys(getRoomIds()).length;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    let result = await aiAssistantCommand.execute({
      prompt: 'Hello, new room!',
      roomName: 'My Test Room',
    });

    // Check that a new room was created
    let currentRoomIds = getRoomIds();
    let currentRoomCount = currentRoomIds.length;
    assert.strictEqual(
      currentRoomCount,
      initialRoomCount + 1,
      'A new room should be created',
    );

    let nameState = getRoomState(result.roomId, 'm.room.name', '');
    assert.strictEqual(
      nameState.name,
      'My Test Room',
      'Room should have the expected name',
    );

    // Check that a message was sent to the new room
    let messages = getRoomEvents(result.roomId);
    assert.ok(messages.length > 0, 'Message should be sent to new room');
    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);
    let boxelMessage = lastMessage.content.body;
    assert.strictEqual(boxelMessage, 'Hello, new room!');
  });

  test('uses existing room when roomId is provided', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'existing-room-test',
    });

    let initialMessageCount = getRoomEvents(roomId).filter(
      (event) => event.type === 'm.room.message',
    ).length;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello, existing room!',
      roomId,
    });

    // Check that a message was sent to the existing room
    let messages = getRoomEvents(roomId).filter(
      (event) => event.type === 'm.room.message',
    );
    assert.strictEqual(
      messages.length,
      initialMessageCount + 1,
      'One new message should be sent',
    );

    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);

    let boxelMessage = lastMessage.content.body;
    assert.strictEqual(boxelMessage, 'Hello, existing room!');
  });

  test('handles attached cards', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-attached-cards',
    });

    let store = getService('store');

    // Attach simple cards
    const card1 = (await store.get(`${testRealmURL}empty1.json`)) as CardDef;
    const card2 = (await store.get(`${testRealmURL}empty2.json`)) as CardDef;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with attached cards!',
      roomId,
      attachedCards: [card1, card2],
    });

    // Check that message with attachments was sent
    let messages = getRoomEvents(roomId);
    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);

    let boxelMessage = lastMessage.content.body;
    assert.strictEqual(boxelMessage, 'Hello with attached cards!');

    let boxelMessageData = JSON.parse(lastMessage.content.data);
    assert.strictEqual(
      boxelMessageData.attachedCards.length,
      2,
      'Two attached cards should be present',
    );
  });

  test('handles "new" as roomId to create new room', async function (assert) {
    let initialRoomCount = Object.keys(getRoomIds()).length;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    let result = await aiAssistantCommand.execute({
      prompt: 'Hello, new room with "new"!',
      roomId: 'new',
    });

    // Check that a new room was created
    let currentRoomIds = getRoomIds();
    let currentRoomCount = currentRoomIds.length;
    assert.strictEqual(
      currentRoomCount,
      initialRoomCount + 1,
      'A new room should be created',
    );

    // Check that a message was sent to the new room
    let messages = getRoomEvents(result.roomId);
    assert.ok(messages.length > 0, 'Message should be sent to new room');
    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);
    let boxelMessage = lastMessage.content.body;
    assert.strictEqual(
      boxelMessage,
      'Hello, new room with "new"!',
      'Message should be sent to the new room',
    );

    let skillsState = getRoomState(
      result.roomId,
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
    );
    assert.deepEqual(
      skillsState.enabledSkillCards.map(
        (skill: { sourceUrl: string }) => skill.sourceUrl,
      ),
      [skillsIndexId],
      'the new room has the default skill',
    );
  });

  test('creates a new room with the requested skills already in it', async function (assert) {
    let skill1Id = `${testRealmURL}skill1`;
    let skill2Id = `${testRealmURL}skill2`;
    let defaultSkillURL =
      getService('network').virtualNetwork.toURL(skillsIndexId).href;
    let updates = 0;
    let originalExecute = UpdateRoomSkillsTool.prototype.execute;
    try {
      // @ts-expect-error abusing JS to test this
      UpdateRoomSkillsTool.prototype.execute = async function (input) {
        updates++;
        return await originalExecute.call(this, input);
      };

      let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
      let result = await aiAssistantCommand.execute({
        roomId: 'new',
        // skill1 is named twice, and so is the default skill, by its URL
        skillCardIds: [skill2Id, skill1Id, `${skill1Id}.json`, defaultSkillURL],
      });

      let skillsState = getRoomState(
        result.roomId,
        APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
        '',
      );
      assert.deepEqual(
        skillsState.enabledSkillCards.map(
          (skill: { sourceUrl: string }) => skill.sourceUrl,
        ),
        [skillsIndexId, skill2Id, skill1Id],
        'the room has each skill once, the default one first and the others in the order requested',
      );
      assert.strictEqual(
        updates,
        0,
        'the skills are not added in a second pass',
      );
    } finally {
      UpdateRoomSkillsTool.prototype.execute = originalExecute;
    }
  });

  test('a skill named as both enabled and disabled is only enabled', async function (assert) {
    let skill1Id = `${testRealmURL}skill1`;
    let matrixService = getService('matrix-service');
    let uploadCards = matrixService.uploadCards.bind(matrixService);
    let uploaded: string[] = [];
    matrixService.uploadCards = async (cards) => {
      uploaded.push(...cards.map((card) => card.id));
      return await uploadCards(cards);
    };

    let { roomId } = await new CreateAiAssistantRoomTool(
      toolService.toolContext,
    ).execute({
      name: 'Skills',
      enabledSkillIds: [skill1Id],
      // the same skill, by an id that only matches once it is loaded
      disabledSkillIds: [`${skill1Id}.json`],
    });

    let skillsState = getRoomState(
      roomId,
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
    );
    assert.deepEqual(
      skillsState.enabledSkillCards.map(
        (skill: { sourceUrl: string }) => skill.sourceUrl,
      ),
      [skill1Id],
    );
    assert.deepEqual(skillsState.disabledSkillCards, []);
    assert.deepEqual(uploaded, [skill1Id], 'the skill is uploaded once');
  });

  test('opens a new room with the default skills when a requested skill cannot be added', async function (assert) {
    let roomsBefore = getRoomIds();
    let matrixService = getService('matrix-service');
    // Only skill cards go through here. The default skill is a markdown file.
    // It fails once, so a second try would succeed.
    let uploadCards = matrixService.uploadCards.bind(matrixService);
    let uploads = 0;
    matrixService.uploadCards = async (cards) => {
      if (uploads++ === 0) {
        throw new Error('upload failed');
      }
      return await uploadCards(cards);
    };
    let openedRoomId: string | undefined;
    let originalOpen = OpenAiAssistantRoomTool.prototype.execute;
    try {
      // @ts-expect-error abusing JS to test this
      OpenAiAssistantRoomTool.prototype.execute = async function (input) {
        openedRoomId = input.roomId;
      };

      let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
      await assert.rejects(
        aiAssistantCommand.execute({
          roomId: 'new',
          openRoom: true,
          prompt: 'Use the skill',
          skillCardIds: [`${testRealmURL}skill1`],
        }),
        /upload failed/,
        'the caller hears that the skill was not added',
      );
    } finally {
      OpenAiAssistantRoomTool.prototype.execute = originalOpen;
    }

    let newRoomIds = getRoomIds().filter((id) => !roomsBefore.includes(id));
    assert.strictEqual(newRoomIds.length, 1, 'one room is created');
    assert.strictEqual(openedRoomId, newRoomIds[0], 'the new room opens');
    let skillsState = getRoomState(
      newRoomIds[0],
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
    );
    assert.deepEqual(
      skillsState.enabledSkillCards.map(
        (skill: { sourceUrl: string }) => skill.sourceUrl,
      ),
      [skillsIndexId],
      'the room has the default skill',
    );
    assert.deepEqual(
      getRoomEvents(newRoomIds[0]).filter(
        (event) => event.type === 'm.room.message',
      ),
      [],
      'the prompt is not sent without the skill',
    );
  });

  test('does not create a second room when the first may have been made', async function (assert) {
    let roomsBefore = getRoomIds();
    let matrixService = getService('matrix-service');
    let createRoom = matrixService.createRoom.bind(matrixService);
    matrixService.createRoom = async (...args) => {
      await createRoom(...args);
      throw new Error('response lost');
    };
    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await assert.rejects(
      aiAssistantCommand.execute({
        roomId: 'new',
        skillCardIds: [`${testRealmURL}skill1`],
      }),
      /response lost/,
    );
    assert.strictEqual(
      getRoomIds().filter((id) => !roomsBefore.includes(id)).length,
      1,
      'the room is asked for once',
    );
  });

  test('handles clientGeneratedId', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-client-id',
    });

    let initialMessageCount = getRoomEvents(roomId).filter(
      (event) => event.type === 'm.room.message',
    ).length;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);

    let clientGeneratedId = 'unique-client-id-123';
    await aiAssistantCommand.execute({
      prompt: 'Hello with clientGeneratedId!',
      roomId,
      clientGeneratedId,
    });

    // Check that a message was sent to the room
    let messages = getRoomEvents(roomId).filter(
      (event) => event.type === 'm.room.message',
    );
    assert.strictEqual(
      messages.length,
      initialMessageCount + 1,
      'One new message should be sent',
    );

    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);
    assert.strictEqual(
      lastMessage.content.body,
      'Hello with clientGeneratedId!',
      'Message should match the prompt',
    );

    // Verify the clientGeneratedId is present in the message
    assert.strictEqual(
      lastMessage.content.clientGeneratedId,
      clientGeneratedId,
      'Message should include the clientGeneratedId',
    );
  });

  test('sets active LLM model when llmModel is provided', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-llm-model',
    });
    let model = DEFAULT_FALLBACK_MODELS[0].modelId;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with custom LLM!',
      roomId,
      llmModel: model,
    });

    // Check that the LLM model was set in room state
    let llmState = getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, '');
    assert.ok(llmState, 'LLM state should be present in room');
    assert.strictEqual(
      llmState.model,
      model,
      'LLM model should be set to the requested model',
    );
  });

  test('does not change the mode when the requested model is unknown', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-unknown-llm-and-mode',
    });

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await assert.rejects(
      aiAssistantCommand.execute({
        prompt: 'Hello with an unknown LLM!',
        roomId,
        llmModel: 'no-such/model',
        llmMode: 'act',
      }),
      /Unknown model: no-such\/model/,
      'the unknown model is rejected',
    );

    assert.throws(
      () => getRoomState(roomId, APP_BOXEL_LLM_MODE, ''),
      /M_NOT_FOUND/,
      'no LLM mode state is written when the model is rejected',
    );
  });

  test('does not create a room when the requested model is unknown', async function (assert) {
    let initialRoomIds = [...getRoomIds()];

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await assert.rejects(
      aiAssistantCommand.execute({
        prompt: 'Hello with an unknown LLM!',
        roomId: 'new',
        openRoom: true,
        llmModel: 'no-such/model',
      }),
      /Unknown model: no-such\/model/,
      'the unknown model is rejected',
    );

    assert.deepEqual(getRoomIds(), initialRoomIds, 'no room is created');
  });

  test('does not set a model the model picker does not offer', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-unknown-llm',
    });
    let command = new SetActiveLLMTool(toolService.toolContext);

    await assert.rejects(
      command.execute({ roomId, model: 'no-such/model', mode: 'act' }),
      /Unknown model: no-such\/model\. Models this room can use: /,
      'the unknown model is rejected',
    );

    assert.throws(
      () => getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, ''),
      /M_NOT_FOUND/,
      'no active LLM state is written for an unknown model',
    );
  });

  test('does not set a model when the requested LLM mode is invalid', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-invalid-llm-mode',
    });
    let command = new SetActiveLLMTool(toolService.toolContext);

    await assert.rejects(
      command.execute({
        roomId,
        model: DEFAULT_FALLBACK_MODELS[0].modelId,
        mode: 'code',
      }),
      /mode must be "act" or "ask"/,
      'the invalid mode is rejected',
    );

    assert.throws(
      () => getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, ''),
      /M_NOT_FOUND/,
      'no active LLM state is written when the invocation is invalid',
    );
  });

  test('adds skill cards to room', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-skills',
    });

    let store = getService('store');

    // Load skill cards
    const skillCard1 = (await store.get(`${testRealmURL}skill1.json`)) as Skill;
    const skillCard2 = (await store.get(`${testRealmURL}skill2.json`)) as Skill;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with skill cards!',
      roomId,
      skillCards: [skillCard1, skillCard2],
    });

    // Check that skills were added to room
    let skillsState = getRoomState(
      roomId,
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
    );
    assert.ok(skillsState, 'Skills state should be present in room');
    assert.strictEqual(
      skillsState.enabledSkillCards.length,
      2,
      'At least two skills should be added to room',
    );
  });

  test('adds skill cards to room without sending prompt', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-skills',
    });

    let store = getService('store');

    // Load skill cards
    const skillCard1 = (await store.get(`${testRealmURL}skill1.json`)) as Skill;
    const skillCard2 = (await store.get(`${testRealmURL}skill2.json`)) as Skill;

    // Check message count BEFORE executing command
    let initialMessageCount = getRoomEvents(roomId).filter(
      (event) => event.type === 'm.room.message',
    ).length;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      roomId,
      skillCards: [skillCard1, skillCard2],
    });

    // Check that skills were added to room
    let skillsState = getRoomState(
      roomId,
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
    );
    assert.strictEqual(
      skillsState.enabledSkillCards.length,
      2,
      'At least two skills should be added to room',
    );

    // Check that no message was sent (since no prompt was provided)
    let currentMessageCount = getRoomEvents(roomId).filter(
      (event) => event.type === 'm.room.message',
    ).length;

    assert.strictEqual(
      currentMessageCount,
      initialMessageCount,
      'No message should be sent when no prompt is provided',
    );
  });

  test('loads skill cards by ID', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-skill-ids',
    });

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with skill card IDs!',
      roomId,
      skillCardIds: [`${testRealmURL}skill1`, `${testRealmURL}skill2`],
    });

    // Check that skills were added to room
    let skillsState = getRoomState(
      roomId,
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
    );
    assert.ok(skillsState, 'Skills state should be present in room');
    assert.strictEqual(
      skillsState.enabledSkillCards.length,
      2,
      'At least two skills should be added to room',
    );
  });

  test('loads attached cards by ID', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-attached-card-ids',
    });

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with attached card IDs!',
      roomId,
      attachedCardIds: [
        `${testRealmURL}empty1.json`,
        `${testRealmURL}empty2.json`,
      ],
    });

    // Check that message with attachments was sent
    let messages = getRoomEvents(roomId);
    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);

    let boxelMessageData = JSON.parse(lastMessage.content.data);
    assert.strictEqual(
      boxelMessageData.attachedCards.length,
      2,
      'Two attached cards should be present',
    );
  });

  test('opens the room when openRoom is true', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-to-open',
    });

    // Spy on OpenAiAssistantRoomTool execution
    let openRoomExecuted = false;
    let originalOpenFunction = OpenAiAssistantRoomTool.prototype.execute;

    try {
      // @ts-expect-error abusing JS to test this
      OpenAiAssistantRoomTool.prototype.execute = async function (input) {
        openRoomExecuted = true;
        assert.strictEqual(input.roomId, roomId, 'Room ID should match');
      };

      let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
      await aiAssistantCommand.execute({
        prompt: 'Hello, open this room!',
        roomId,
        openRoom: true,
      });

      assert.true(
        openRoomExecuted,
        'OpenAiAssistantRoomTool should be executed',
      );
    } finally {
      OpenAiAssistantRoomTool.prototype.execute = originalOpenFunction;
    }
  });

  test('sends message with attachedFileIdentifiers', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-attached-files',
    });

    const fileURLs = [`${testRealmURL}file1.gts`, `${testRealmURL}file2.gts`];

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with attached files!',
      roomId,
      attachedFileIdentifiers: fileURLs,
    });

    // Check that message with file URLs was sent
    let messages = getRoomEvents(roomId);
    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);

    let boxelMessageData = JSON.parse(lastMessage.content.data);
    assert.deepEqual(
      boxelMessageData.attachedFiles.map((file: any) => file.sourceUrl),
      fileURLs,
      'File URLs should be included in message',
    );
  });

  test('sends message with openCardIds', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-with-open-cards',
    });

    const openCardIds = [`${testRealmURL}empty1`, `${testRealmURL}empty2`];

    let store = getService('store');

    // Attach simple cards
    const card1 = (await store.get(`${testRealmURL}empty1.json`)) as CardDef;
    const card2 = (await store.get(`${testRealmURL}empty2.json`)) as CardDef;

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);
    await aiAssistantCommand.execute({
      prompt: 'Hello with open cards!',
      roomId,
      attachedCards: [card1, card2],
      openCardIds,
    });

    // Check that message with open card IDs was sent
    let messages = getRoomEvents(roomId);
    let lastMessage = messages[messages.length - 1];
    assert.strictEqual(lastMessage.content.msgtype, APP_BOXEL_MESSAGE_MSGTYPE);

    let boxelMessageData = JSON.parse(lastMessage.content.data);
    assert.deepEqual(
      boxelMessageData.context.openCardIds,
      openCardIds,
      'Open card IDs should be included in message',
    );
  });

  test('sets activeLLMMode when llmMode is provided', async function (assert) {
    let roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-for-llm-mode-test',
    });

    let aiAssistantCommand = new UseAiAssistantTool(toolService.toolContext);

    // Test setting LLM mode to 'act'
    await aiAssistantCommand.execute({
      prompt: 'test prompt',
      roomId,
      llmMode: 'act',
    });

    // Check that the LLM mode was set in room state
    let llmModeState = getRoomState(roomId, APP_BOXEL_LLM_MODE, '');
    assert.ok(llmModeState, 'LLM mode state should be present in room');
    assert.strictEqual(
      llmModeState.mode,
      'act',
      'LLM mode should be set to act',
    );
  });
});

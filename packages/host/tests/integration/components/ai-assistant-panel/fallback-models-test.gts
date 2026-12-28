import {
  click,
  fillIn,
  find,
  settled,
  triggerEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import type { Loader } from '@cardstack/runtime-common/loader';

import {
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_LLM_MODE,
  DEFAULT_FALLBACK_MODELS,
} from '@cardstack/runtime-common/matrix-constants';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import type MatrixService from '@cardstack/host/services/matrix-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import SendAiAssistantMessageTool from '@cardstack/host/tools/send-ai-assistant-message';
import SetActiveLLMTool from '@cardstack/host/tools/set-active-llm';

import {
  testRealmURL,
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupOnSave,
  setupOperatorModeStateCleanup,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
} from '../../../helpers';
import { setupMockMatrix } from '../../../helpers/mock-matrix';
import { MockClient } from '../../../helpers/mock-matrix/_client';
import { renderComponent } from '../../../helpers/render-component';
import { setupRenderingTest } from '../../../helpers/setup';

const CURATED_MODEL_ID = 'anthropic/claude-sonnet-4.6';
const CURATED_ROW = DEFAULT_FALLBACK_MODELS.find(
  (m) => m.modelId === CURATED_MODEL_ID,
)!;
const NON_CURATED_MODEL_ID = 'some-non-curated/model';

module('Integration | ai-assistant-panel | fallback-models', function (hooks) {
  const realmName = 'Fallback Models Test Realm';
  let loader: Loader;
  let operatorModeStateService: OperatorModeStateService;

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);

  hooks.beforeEach(function () {
    loader = getService('loader-service').loader;
  });

  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
    now: (() => {
      let clock = new Date(2026, 4, 25).getTime();
      return () => (clock += 10);
    })(),
  });

  let {
    createAndJoinRoom,
    getRoomEvents,
    getRoomState,
    simulateRemoteMessage,
  } = mockMatrixUtils;

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    operatorModeStateService = this.owner.lookup(
      'service:operator-mode-state-service',
    ) as OperatorModeStateService;

    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          '.realm.json': `{ "name": "${realmName}" }`,
        },
      }),
    );
  });

  function getMatrixService(): MatrixService {
    return getService('matrix-service') as MatrixService;
  }

  function freshRoom(): string {
    return createAndJoinRoom({
      sender: '@testuser:localhost',
      name: `fallback-test-room-${Math.random().toString(36).slice(2, 8)}`,
    });
  }

  async function setCardInOperatorModeState() {
    operatorModeStateService.restore({ stacks: [[]] });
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

  async function renderAiAssistantPanel(): Promise<string> {
    await setCardInOperatorModeState();
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        noop = () => {};
        <template><OperatorMode @onClose={{this.noop}} /></template>
      },
    );
    return openAiAssistant();
  }

  test('resolveActiveLLMConfig fills caps from DEFAULT_FALLBACK_MODELS for a curated model when no systemCard', async function (assert) {
    let roomId = freshRoom();
    let matrixService = getMatrixService();
    assert.strictEqual(
      matrixService.systemCard,
      undefined,
      'precondition: no systemCard',
    );

    let caps = matrixService.resolveActiveLLMConfig(roomId, CURATED_MODEL_ID);

    assert.strictEqual(
      caps.toolsSupported,
      CURATED_ROW.toolsSupported,
      'toolsSupported from curated row',
    );
    assert.deepEqual(
      caps.inputModalities,
      CURATED_ROW.inputModalities,
      'inputModalities from curated row',
    );
    assert.strictEqual(
      caps.reasoningEffort,
      undefined,
      'reasoningEffort never auto-filled from the curated fallback',
    );
  });

  test('resolveActiveLLMConfig falls to conservative floor for a non-curated model with no prior event', async function (assert) {
    let roomId = freshRoom();
    let matrixService = getMatrixService();

    let caps = matrixService.resolveActiveLLMConfig(
      roomId,
      NON_CURATED_MODEL_ID,
    );

    assert.false(
      caps.toolsSupported,
      'conservative floor disables tools for an unknown model',
    );
    assert.deepEqual(
      caps.inputModalities,
      ['text'],
      'conservative floor limits modalities to text',
    );
    assert.strictEqual(
      caps.reasoningEffort,
      undefined,
      'reasoningEffort stays undefined at the floor',
    );
  });

  test('resolveActiveLLMConfig: caller override beats DEFAULT_FALLBACK_MODELS', async function (assert) {
    let roomId = freshRoom();
    let matrixService = getMatrixService();

    let caps = matrixService.resolveActiveLLMConfig(roomId, CURATED_MODEL_ID, {
      toolsSupported: false,
    });

    assert.false(
      caps.toolsSupported,
      'explicit caller override wins over the curated row',
    );
    assert.deepEqual(
      caps.inputModalities,
      CURATED_ROW.inputModalities,
      'fields not overridden still come from the curated row',
    );
  });

  test('resolveActiveLLMConfig rehydrates caps from a prior valid event for the same model', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let matrixService = getMatrixService();

    // Seed a prior valid active-llm event for an uncurated model. The dumb
    // wire writer ships the caps verbatim, and the timeline propagates them
    // back into the local MatrixRoom event list.
    await matrixService.sendActiveLLMEvent(roomId, 'uncurated/model-x', {
      toolsSupported: true,
      inputModalities: ['text', 'audio'],
    });
    await waitUntil(() =>
      matrixService
        .getRoomData(roomId)
        ?.events?.some(
          (e) =>
            e.type === APP_BOXEL_ACTIVE_LLM &&
            (e as { content?: { model?: string } }).content?.model ===
              'uncurated/model-x',
        ),
    );

    let caps = matrixService.resolveActiveLLMConfig(
      roomId,
      'uncurated/model-x',
    );

    assert.true(
      caps.toolsSupported,
      'toolsSupported rehydrated from prior event',
    );
    assert.deepEqual(
      caps.inputModalities,
      ['text', 'audio'],
      'inputModalities rehydrated from prior event',
    );
  });

  test('resolveActiveLLMConfig skips a prior broken event and falls to the conservative floor', async function (assert) {
    let roomId = await renderAiAssistantPanel();
    let matrixService = getMatrixService();

    // Seed a CS-11249-era broken event: caps missing. Layer 4 must filter it
    // out and resolution must drop to the conservative floor.
    simulateRemoteMessage(
      roomId,
      '@testuser:localhost',
      { model: 'uncurated/broken-model' },
      { type: APP_BOXEL_ACTIVE_LLM, state_key: '' },
    );
    await waitUntil(() =>
      matrixService
        .getRoomData(roomId)
        ?.events?.some(
          (e) =>
            e.type === APP_BOXEL_ACTIVE_LLM &&
            (e as { content?: { model?: string } }).content?.model ===
              'uncurated/broken-model',
        ),
    );

    let caps = matrixService.resolveActiveLLMConfig(
      roomId,
      'uncurated/broken-model',
    );

    assert.false(
      caps.toolsSupported,
      'broken prior event ignored; tools disabled at the floor',
    );
    assert.deepEqual(
      caps.inputModalities,
      ['text'],
      'broken prior event ignored; modalities at the floor',
    );
  });

  test('sendActiveLLMEvent ships resolved caps on the wire for a curated model', async function (assert) {
    let roomId = freshRoom();
    let matrixService = getMatrixService();

    await matrixService.sendActiveLLMEvent(roomId, CURATED_MODEL_ID);

    let state = getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, '');
    assert.deepEqual(
      state,
      {
        model: CURATED_MODEL_ID,
        toolsSupported: CURATED_ROW.toolsSupported,
        reasoningEffort: undefined,
        inputModalities: CURATED_ROW.inputModalities,
      },
      'state event reflects the resolved caps; reasoningEffort stays undefined',
    );
  });

  test('sendActiveLLMEvent preserves an explicit caller override on the wire', async function (assert) {
    let roomId = freshRoom();
    let matrixService = getMatrixService();

    await matrixService.sendActiveLLMEvent(roomId, CURATED_MODEL_ID, {
      toolsSupported: false,
    });

    let state = getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, '');
    assert.false(
      state?.toolsSupported,
      'caller override survives the internal resolver',
    );
    assert.deepEqual(
      state?.inputModalities,
      CURATED_ROW.inputModalities,
      'fields not overridden still come from the curated row',
    );
  });

  test('picker shows the curated fallback models when no systemCard is configured', async function (assert) {
    let matrixService = getMatrixService();
    assert.strictEqual(
      matrixService.systemCard,
      undefined,
      'precondition: no systemCard',
    );

    await renderAiAssistantPanel();
    await click('[data-test-llm-select-selected]');
    await waitFor('.menu-content');

    for (let row of DEFAULT_FALLBACK_MODELS) {
      await waitUntil(() =>
        document
          .querySelector('.menu-content')
          ?.textContent?.includes(row.displayName),
      );
      assert
        .dom('.menu-content')
        .containsText(
          row.displayName,
          `picker shows ${row.displayName} from the curated fallback list`,
        );
    }
  });

  module('switching models twice', function (hooks) {
    const [ORIGINAL, FIRST, SECOND] = DEFAULT_FALLBACK_MODELS.map(
      (m) => m.modelId,
    );

    let { sendStateEvent, getStateEvent } = MockClient.prototype;
    let releaseFirstWrite: () => void;
    let requestedModels: string[];

    hooks.beforeEach(function () {
      requestedModels = [];
      releaseFirstWrite = () => {};
    });

    hooks.afterEach(function () {
      releaseFirstWrite();
      MockClient.prototype.sendStateEvent = sendStateEvent;
      MockClient.prototype.getStateEvent = getStateEvent;
    });

    // Holds the first model write until `releaseFirstWrite()`, whatever request
    // timeout it was sent with, as a response whose body stalls does.
    function holdFirstModelWrite() {
      let held = new Promise<void>((resolve) => (releaseFirstWrite = resolve));
      MockClient.prototype.sendStateEvent = async function (
        this: MockClient,
        ...args: any[]
      ) {
        let [, eventType, content] = args;
        if (eventType === APP_BOXEL_ACTIVE_LLM) {
          requestedModels.push(content.model);
          if (requestedModels.length === 1) {
            await held;
          }
        }
        return (sendStateEvent as any).apply(this, args);
      } as typeof sendStateEvent;
    }

    // Not `click()`: it waits for the app to settle, which it can't do while a
    // write is held.
    async function pickModel(modelId: string) {
      find('[data-test-llm-select-selected]')!
        .closest<HTMLElement>('[data-test-pill-menu-button]')!
        .click();
      let option = `[data-test-llm-select-item="${modelId}"] [data-test-llm-select-option-button]`;
      await waitFor(option);
      (find(option) as HTMLElement).click();
      await waitFor(`[data-test-llm-select-selected="${modelId}"]`);
    }

    async function renderPanelOnOriginalModel() {
      let roomId = await renderAiAssistantPanel();
      await getMatrixService().sendActiveLLMEvent(roomId, ORIGINAL);
      await waitFor(`[data-test-llm-select-selected="${ORIGINAL}"]`);
      return roomId;
    }

    let modelOf = (roomId: string) =>
      getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, '')?.model;

    test('the room ends on the second model when the first write is slow', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      holdFirstModelWrite();

      await pickModel(FIRST);
      await waitUntil(() => requestedModels.length === 1);
      await pickModel(SECOND);
      assert
        .dom('[data-test-llm-select-selected]')
        .hasAttribute(
          'data-test-llm-select-selected',
          SECOND,
          'the picker shows the second model while the first write is held',
        );

      releaseFirstWrite();
      await waitUntil(() => requestedModels.length === 2);
      await settled();
      assert.deepEqual(requestedModels, [FIRST, SECOND]);
      assert.strictEqual(modelOf(roomId), SECOND, 'the room is on the second');
      assert
        .dom('[data-test-llm-select-selected]')
        .hasAttribute('data-test-llm-select-selected', SECOND);
    });

    test('the second model is written when the first write never answers', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      holdFirstModelWrite();

      let first = getMatrixService()
        .sendActiveLLMEvent(roomId, FIRST)
        .then(
          () => 'answered',
          () => 'gave up',
        );
      await waitUntil(() => requestedModels.length === 1);
      await pickModel(SECOND);

      // The first write gives up after 10 seconds.
      await waitUntil(() => modelOf(roomId) === SECOND, { timeout: 15_000 });
      assert.strictEqual(await first, 'gave up');
      assert.deepEqual(requestedModels, [FIRST, SECOND]);
    });

    test('the room ends on its original model when that is picked again during a switch', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      holdFirstModelWrite();

      await pickModel(FIRST);
      await waitUntil(() => requestedModels.length === 1);
      await pickModel(ORIGINAL);

      releaseFirstWrite();
      await settled();
      await waitUntil(() => modelOf(roomId) === ORIGINAL);
      assert.deepEqual(requestedModels, [FIRST, ORIGINAL]);
    });

    test('a model is saved when a skills read before it never answers', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      let rejectRead: ((e: Error) => void) | undefined;
      MockClient.prototype.getStateEvent = () =>
        new Promise((_, reject) => (rejectRead = reject));

      let read = getMatrixService()
        .updateSkillsAndToolsIfNeeded(roomId)
        .then(
          () => 'answered',
          () => 'gave up',
        );
      await waitUntil(() => rejectRead);
      await pickModel(FIRST);

      try {
        // The read gives up after 10 seconds.
        await waitUntil(() => modelOf(roomId) === FIRST, { timeout: 15_000 });
      } finally {
        // QUnit fails the test if this late rejection is unhandled.
        rejectRead!(new Error('late rejection'));
      }
      assert.strictEqual(await read, 'gave up');
      await settled();
      assert.dom('[data-test-llm-switch-error]').doesNotExist();
    });

    test('a failed switch tells the user, and a message waiting behind it is sent', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      let failFirstWrite: ((e: Error) => void) | undefined;
      MockClient.prototype.sendStateEvent = async function (
        this: MockClient,
        ...args: any[]
      ) {
        if (args[1] === APP_BOXEL_ACTIVE_LLM && !failFirstWrite) {
          await new Promise((_, reject) => (failFirstWrite = reject));
        }
        return (sendStateEvent as any).apply(this, args);
      } as typeof sendStateEvent;
      let sentMessages = () =>
        getRoomEvents(roomId).filter((e) => e.type === 'm.room.message').length;

      await pickModel(FIRST);
      await waitUntil(() => failFirstWrite);
      let sent = getMatrixService().sendMessage(roomId, 'Hello');
      assert.strictEqual(sentMessages(), 0, 'the message waits for the save');
      failFirstWrite!(new Error('write failed'));
      await sent;
      await settled();

      assert.strictEqual(sentMessages(), 1, 'the message is sent');
      assert.strictEqual(modelOf(roomId), ORIGINAL);
      assert
        .dom('[data-test-llm-select-selected]')
        .hasAttribute('data-test-llm-select-selected', ORIGINAL);
      assert
        .dom('[data-test-llm-switch-error]')
        .includesText("Couldn't switch models. Try again.");
      assert
        .dom('[aria-live="polite"] [data-test-llm-switch-error]')
        .exists('the message is added to a region screen readers announce');

      await pickModel(FIRST);
      await settled();
      assert.strictEqual(modelOf(roomId), FIRST);
      assert.dom('[data-test-llm-switch-error]').doesNotExist();
    });

    test('nothing is sent while a switch to Ask is pending, and a failed one says the chat is still in Act', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      let matrixService = getMatrixService();
      await matrixService.sendLLMModeEvent(roomId, 'act');
      await matrixService.sendMessage(roomId, 'Earlier message');
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'There was an error',
        msgtype: 'm.text',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        errorMessage: 'AI bot error',
      });
      let retry = '[data-test-alert-action-button="Retry"]';
      await waitFor(retry);
      let file = matrixService.fileAPI.createFileDef({
        sourceUrl: `${testRealmURL}.realm.json`,
        name: '.realm.json',
      });
      matrixService.setFilesToSend(roomId, [file]);
      await fillIn('[data-test-message-field]', 'Do it');
      let sendButton = '[data-test-send-message-btn]';
      assert.dom(sendButton).isEnabled();

      let failWrite: ((e: Error) => void) | undefined;
      MockClient.prototype.sendStateEvent = () =>
        new Promise((_, reject) => (failWrite = reject));
      let sentMessages = () =>
        getRoomEvents(roomId).filter(
          (e) =>
            e.type === 'm.room.message' && e.sender === '@testuser:localhost',
        ).length;
      let mode = (value: string) =>
        `[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="${value}"]`;

      // Not `click()` or `triggerKeyEvent()`: they wait for the app to settle,
      // which it can't do while the write is held.
      (find(mode('ask')) as HTMLElement).click();
      await waitUntil(() => failWrite);
      assert.dom(mode('ask')).isChecked();
      assert.dom(sendButton).isDisabled();
      (find(sendButton) as HTMLElement).click();
      find('[data-test-message-field]')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
      (find(retry) as HTMLElement).click();
      let toolSend = new SendAiAssistantMessageTool(
        getService('tool-service').toolContext,
      )
        .execute({ roomId, prompt: 'Fix this' })
        .then(
          () => 'sent',
          (e: Error) => e.message,
        );
      await new Promise((resolve) => setTimeout(resolve, 300));

      failWrite!(new Error('write failed'));
      MockClient.prototype.sendStateEvent = sendStateEvent;
      assert.strictEqual(
        await toolSend,
        'The message was not sent, because the chat could not switch between Ask and Act.',
      );
      await settled();
      assert.strictEqual(sentMessages(), 1, 'only the earlier message is sent');
      assert.dom('[data-test-message-field]').hasValue('Do it');
      assert.deepEqual(matrixService.getFilesToSend(roomId), [file]);
      assert.dom(mode('act')).isChecked('the toggle is back on Act');
      assert
        .dom('[data-test-llm-switch-error]')
        .includesText(
          "Couldn't switch to Ask. This chat is still in Act. Try again.",
        );

      await click(sendButton);
      await waitUntil(() => sentMessages() === 2);
      await settled();
      assert.dom('[data-test-message-field]').hasNoValue();
      assert.dom('[data-test-llm-switch-error]').doesNotExist();
    });

    test('a failed switch to Act says the chat is still in Ask, beside a failed model switch', async function (assert) {
      await renderPanelOnOriginalModel();
      // Late enough for the picker to show the pick first.
      MockClient.prototype.sendStateEvent = () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('write failed')), 200),
        );
      let act =
        '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="act"]';

      await click(act);
      await pickModel(FIRST);
      await settled();
      assert
        .dom('[data-test-llm-switch-error]')
        .includesText(
          "Couldn't switch models. Try again. Couldn't switch to Act. This chat is still in Ask. Try again.",
        );

      MockClient.prototype.sendStateEvent = sendStateEvent;
      await click(act);
      assert
        .dom('[data-test-llm-switch-error]')
        .includesText("Couldn't switch models. Try again.")
        .doesNotIncludeText('Ask');
    });

    let modeOption = (value: string) =>
      `[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="${value}"]`;
    let sendButton = '[data-test-send-message-btn]';
    let switchError = '[data-test-llm-switch-error]';
    let pause = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    // Not `click()`, for the reason `pickModel` gives.
    let clickNow = (selector: string) =>
      (find(selector) as HTMLElement).click();
    let messagesFromUser = (roomId: string) =>
      getRoomEvents(roomId).filter(
        (e) =>
          e.type === 'm.room.message' && e.sender === '@testuser:localhost',
      );
    let sendWithTool = (roomId: string) =>
      new SendAiAssistantMessageTool(getService('tool-service').toolContext)
        .execute({ roomId, prompt: 'From a tool' })
        .then(
          () => 'sent',
          (e: Error) => e.message,
        );
    let modeOfMessage = async (roomId: string, eventId: string) => {
      let room = getMatrixService().roomResources.get(roomId)!;
      await waitUntil(() => room.events.some((e) => e.event_id === eventId));
      return room.getActiveLLMModeForMessage(eventId);
    };

    // Answers a write of `eventType` without storing it, as a server does whose
    // sync is slow. `deliver` lets the events arrive, or only the one at `index`.
    // With `holdResponses`, the answer waits for `respond`.
    function acceptWithoutDelivering(eventType: string, holdResponses = false) {
      let writes: (() => void)[] = [];
      let respond = () => {};
      let responses = holdResponses
        ? new Promise<void>((resolve) => (respond = resolve))
        : undefined;
      MockClient.prototype.sendStateEvent = async function (
        this: MockClient,
        ...args: any[]
      ) {
        let [roomId, type, content] = args;
        if (type !== eventType) {
          return (sendStateEvent as any).apply(this, args);
        }
        let event_id = `$accepted-${writes.length}`;
        writes.push(() =>
          (this as any).serverState.addRoomEvent(
            '@testuser:localhost',
            { room_id: roomId, type, content },
            { event_id, state_key: '' },
          ),
        );
        await responses;
        return { event_id };
      } as typeof sendStateEvent;
      return {
        writes,
        respond,
        deliver: (index?: number) =>
          writes.forEach((write, i) => {
            if (index === undefined || index === i) {
              write();
            }
          }),
      };
    }

    // A mode change made on another device.
    let changeModeElsewhere = (roomId: string, mode: string) =>
      simulateRemoteMessage(
        roomId,
        '@testuser:localhost',
        { mode },
        { type: APP_BOXEL_LLM_MODE, state_key: '' },
      );

    test('a switch to Act that sync delivers 3 seconds later shows no error, and messages wait for it', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      await fillIn('[data-test-message-field]', 'Do it');
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_LLM_MODE);

      (find(modeOption('act')) as HTMLElement).focus();
      clickNow(modeOption('act'));
      await waitUntil(() => writes.length === 1);
      let toolSend = sendWithTool(roomId);
      await pause(3000);
      assert.dom(switchError).doesNotExist();
      assert.dom(modeOption('act')).isChecked().isFocused();
      assert.dom(sendButton).isDisabled();
      assert.strictEqual(messagesFromUser(roomId).length, 0);

      deliver();
      assert.strictEqual(await toolSend, 'sent');
      await settled();
      await click(sendButton);
      await waitUntil(() => messagesFromUser(roomId).length === 2);
      for (let { event_id } of messagesFromUser(roomId)) {
        assert.strictEqual(await modeOfMessage(roomId, event_id!), 'act');
      }
      assert.dom(switchError).doesNotExist();
    });

    test('a saved switch that sync never delivers stops holding messages back, and the toggle keeps the saved mode', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      await fillIn('[data-test-message-field]', 'Do it');
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_LLM_MODE);

      clickNow(modeOption('act'));
      await waitUntil(() => writes.length === 1);
      assert.dom(sendButton).isDisabled();
      await waitUntil(() => !(find(sendButton) as HTMLButtonElement).disabled, {
        timeout: 15_000,
      });
      assert.dom(modeOption('act')).isChecked();
      assert.dom(switchError).doesNotExist();

      deliver();
      MockClient.prototype.sendStateEvent = sendStateEvent;
      await settled();
      await getMatrixService().sendLLMModeEvent(roomId, 'ask');
      await settled();
      assert
        .dom(modeOption('ask'))
        .isChecked('a later change made elsewhere is shown');
    });

    test('a switch that times out here but reached the server counts as saved', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      let deliver: (() => void) | undefined;
      MockClient.prototype.sendStateEvent = function (
        this: MockClient,
        ...args: any[]
      ) {
        deliver = () => (sendStateEvent as any).apply(this, args);
        return new Promise(() => {});
      } as typeof sendStateEvent;
      let reads = 0;
      MockClient.prototype.getStateEvent = async function (
        this: MockClient,
        ...args: any[]
      ) {
        if (args[1] === APP_BOXEL_LLM_MODE) {
          reads++;
          return { mode: 'act' };
        }
        return (getStateEvent as any).apply(this, args);
      } as typeof getStateEvent;

      clickNow(modeOption('act'));
      await waitUntil(() => deliver);
      MockClient.prototype.sendStateEvent = sendStateEvent;
      let toolSend = sendWithTool(roomId);
      // The write gives up after 10 seconds.
      await waitUntil(() => reads === 1, { timeout: 15_000 });
      await pause(200);
      assert.dom(switchError).doesNotExist();
      assert.dom(modeOption('act')).isChecked();
      assert.strictEqual(messagesFromUser(roomId).length, 0);

      deliver!();
      assert.strictEqual(await toolSend, 'sent');
      await settled();
      let [message] = messagesFromUser(roomId);
      assert.strictEqual(await modeOfMessage(roomId, message.event_id!), 'act');
    });

    test('when neither the save nor the read back answers, no mode is named as a fact', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      MockClient.prototype.sendStateEvent = async () => {
        throw new Error('write failed');
      };
      MockClient.prototype.getStateEvent = async () => {
        throw new Error('read failed');
      };

      await click(modeOption('act'));
      await waitFor(switchError);
      assert
        .dom(switchError)
        .includesText(
          "Couldn't confirm the switch to Act. This chat may be in Act. Try again.",
        )
        .doesNotIncludeText('still');
      assert.dom(modeOption('ask')).isChecked();

      MockClient.prototype.sendStateEvent = sendStateEvent;
      MockClient.prototype.getStateEvent = getStateEvent;
      await getMatrixService().sendLLMModeEvent(roomId, 'act');
      await settled();
      assert
        .dom(switchError)
        .doesNotExist('it goes away once the room is known to be in Act');
    });

    test('a saved model that sync delivers late shows no error', async function (assert) {
      await renderPanelOnOriginalModel();
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_ACTIVE_LLM);

      await pickModel(FIRST);
      await waitUntil(() => writes.length === 1);
      await pause(1500);
      assert.dom(switchError).doesNotExist();
      assert
        .dom('[data-test-llm-select-selected]')
        .hasAttribute('data-test-llm-select-selected', FIRST);

      await pickModel(ORIGINAL);
      // The model sync still shows can be picked again.
      await waitUntil(() => writes.length === 2);
      deliver();
      await settled();
      assert
        .dom('[data-test-llm-select-selected]')
        .hasAttribute('data-test-llm-select-selected', ORIGINAL);
    });

    test('Retry waits for a switch and then sends once, however often it is clicked', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      await getMatrixService().sendMessage(roomId, 'Earlier message');
      simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'There was an error',
        msgtype: 'm.text',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        errorMessage: 'AI bot error',
      });
      let retry = '[data-test-alert-action-button="Retry"]';
      await waitFor(retry);
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_LLM_MODE);

      clickNow(modeOption('act'));
      await waitUntil(() => writes.length === 1);
      clickNow(retry);
      clickNow(retry);
      await pause(300);
      assert.strictEqual(messagesFromUser(roomId).length, 1);

      deliver();
      await waitUntil(() => messagesFromUser(roomId).length === 2);
      await settled();
      assert.strictEqual(messagesFromUser(roomId).length, 2);
      assert.strictEqual(
        await modeOfMessage(roomId, messagesFromUser(roomId)[1].event_id!),
        'act',
      );
    });

    test('a Retry that waits for a switch goes to its own chat when another one is opened', async function (assert) {
      let firstRoom = await renderPanelOnOriginalModel();
      let secondRoom = freshRoom();
      // As many messages as the first chat has: the first chat's read receipts
      // are still looked up by index while the second one opens.
      for (let body of ['Second 1', 'Second 2']) {
        await getMatrixService().sendMessage(secondRoom, body);
      }
      await getMatrixService().sendMessage(firstRoom, 'Earlier message');
      simulateRemoteMessage(firstRoom, '@aibot:localhost', {
        body: 'There was an error',
        msgtype: 'm.text',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        errorMessage: 'AI bot error',
      });
      let retry = '[data-test-alert-action-button="Retry"]';
      await waitFor(retry);
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_LLM_MODE);

      clickNow(modeOption('act'));
      await waitUntil(() => writes.length === 1);
      clickNow(retry);
      clickNow('[data-test-past-sessions-button]');
      let enter = `[data-test-enter-room="${secondRoom}"]`;
      await waitFor(enter);
      clickNow(enter);
      await waitFor(`[data-test-message-field="${secondRoom}"]`);
      getMatrixService().setMessageToSend(secondRoom, 'For the second chat');
      await waitUntil(() => !(find(sendButton) as HTMLButtonElement).disabled);
      assert.dom(modeOption('ask')).isChecked();
      assert.dom(modeOption('act')).isEnabled();
      clickNow(sendButton);
      await waitUntil(() => messagesFromUser(secondRoom).length === 3);
      assert.strictEqual(messagesFromUser(firstRoom).length, 1);

      deliver();
      await waitUntil(() => messagesFromUser(firstRoom).length === 2);
      await settled();
      assert.deepEqual(
        messagesFromUser(firstRoom).map((e) => e.content.body),
        ['Earlier message', 'Earlier message'],
      );
      assert.deepEqual(
        messagesFromUser(secondRoom).map((e) => e.content.body),
        ['Second 1', 'Second 2', 'For the second chat'],
      );
    });

    test('the picker stays on the second model when sync delivers the two saves apart', async function (assert) {
      await renderPanelOnOriginalModel();
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_ACTIVE_LLM);
      await pickModel(FIRST);
      await waitUntil(() => writes.length === 1);
      await pickModel(SECOND);
      await waitUntil(() => writes.length === 2);

      let shown = new Set<string | null>();
      let watch = setInterval(
        () =>
          shown.add(
            find('[data-test-llm-select-selected]')!.getAttribute(
              'data-test-llm-select-selected',
            ),
          ),
        10,
      );
      try {
        deliver(0);
        await pause(500);
        deliver(1);
        await settled();
        await pause(50);
      } finally {
        clearInterval(watch);
      }
      assert.deepEqual([...shown], [SECOND]);
    });

    test('a newer mode that arrives in the same sync as the saved one is shown at once', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      let { writes, deliver } = acceptWithoutDelivering(APP_BOXEL_LLM_MODE);
      changeModeElsewhere(roomId, 'act');
      await waitUntil(() => find(modeOption('act'))!.matches(':checked'));
      clickNow(modeOption('ask'));
      await waitUntil(() => writes.length === 1);

      deliver();
      changeModeElsewhere(roomId, 'act');
      await waitUntil(() => find(modeOption('act'))!.matches(':checked'));
      await waitUntil(() => find(modeOption('ask'))!.matches(':enabled'));
      assert.dom(switchError).doesNotExist();
    });

    test('a newer mode is shown when it arrives before the response to the save', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      changeModeElsewhere(roomId, 'act');
      await waitUntil(() => find(modeOption('act'))!.matches(':checked'));
      let { writes, deliver, respond } = acceptWithoutDelivering(
        APP_BOXEL_LLM_MODE,
        true,
      );
      clickNow(modeOption('ask'));
      await waitUntil(() => writes.length === 1);

      deliver();
      changeModeElsewhere(roomId, 'act');
      await pause(300);
      respond();
      await waitUntil(() => find(modeOption('ask'))!.matches(':enabled'));
      assert.dom(modeOption('act')).isChecked();
    });

    test("another device's mode doesn't end the wait for the saved one, and is shown when that never comes", async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      await fillIn('[data-test-message-field]', 'Do it');
      changeModeElsewhere(roomId, 'act');
      await waitUntil(() => find(modeOption('act'))!.matches(':checked'));
      let { writes } = acceptWithoutDelivering(APP_BOXEL_LLM_MODE);
      clickNow(modeOption('ask'));
      await waitUntil(() => writes.length === 1);

      changeModeElsewhere(roomId, 'act');
      await pause(500);
      assert.dom(modeOption('ask')).isChecked();
      assert.dom(sendButton).isDisabled('it may be older than the saved mode');

      await waitUntil(() => !(find(sendButton) as HTMLButtonElement).disabled, {
        timeout: 15_000,
      });
      assert.dom(modeOption('act')).isChecked();
    });

    for (let sender of ['composer', 'tool']) {
      test(`the mode can't change while a message from the ${sender} is on its way`, async function (assert) {
        let roomId = await renderPanelOnOriginalModel();
        await fillIn('[data-test-message-field]', 'Do it');
        let release: (() => void) | undefined;
        // The first step of a send, before its uploads.
        MockClient.prototype.getStateEvent = async function (
          this: MockClient,
          ...args: any[]
        ) {
          if (!release) {
            await new Promise<void>((resolve) => (release = resolve));
          }
          return (getStateEvent as any).apply(this, args);
        } as typeof getStateEvent;

        (find(modeOption('ask')) as HTMLElement).focus();
        if (sender === 'composer') {
          clickNow(sendButton);
        } else {
          sendWithTool(roomId);
          await waitUntil(() => release);
        }
        clickNow(modeOption('act'));
        await waitUntil(() => release);
        await pause(100);
        assert.dom(modeOption('ask')).isChecked().isFocused();
        assert.dom(modeOption('act')).isDisabled();

        release!();
        await waitUntil(() => messagesFromUser(roomId).length === 1);
        await settled();
        let [message] = messagesFromUser(roomId);
        assert.strictEqual(
          await modeOfMessage(roomId, message.event_id!),
          'ask',
        );
        assert.dom(modeOption('act')).isEnabled();
        await click(modeOption('act'));
        assert.dom(modeOption('act')).isChecked();
      });
    }

    test('an Ask/Act save waits for the model save before it', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      holdFirstModelWrite();
      let modeOf = () => getRoomState(roomId, APP_BOXEL_LLM_MODE, '')?.mode;

      let model = getMatrixService().sendActiveLLMEvent(roomId, FIRST);
      await waitUntil(() => requestedModels.length === 1);
      let mode = getMatrixService().sendLLMModeEvent(roomId, 'act');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.notStrictEqual(modeOf(), 'act', 'the mode waits');

      releaseFirstWrite();
      await Promise.all([model, mode]);
      assert.strictEqual(modeOf(), 'act');

      await new SetActiveLLMTool(
        getService('tool-service').toolContext,
      ).execute({ roomId, model: SECOND, mode: 'ask' });
      assert.strictEqual(modelOf(roomId), SECOND);
      assert.strictEqual(modeOf(), 'ask', 'one call can save both');
    });

    test('a failed switch is in view at the end of a long chat, and pointed to from further up', async function (assert) {
      let roomId = await renderPanelOnOriginalModel();
      for (let i = 0; i < 15; i++) {
        await getMatrixService().sendMessage(roomId, `Message ${i}`);
      }
      await settled();
      // Late enough for the picker to show the pick first.
      MockClient.prototype.sendStateEvent = () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('write failed')), 200),
        );
      let error = '[data-test-llm-switch-error]';
      let viewport = find(
        '[data-test-ai-assistant-conversation] [data-test-pretui-stick-to-bottom-viewport]',
      )!;
      let isInView = () =>
        find(error)!.getBoundingClientRect().bottom <=
        viewport.getBoundingClientRect().bottom;

      await pickModel(FIRST);
      await waitFor(error);
      await settled();
      assert.true(isInView(), 'the chat follows to the message');

      await getMatrixService().sendMessage(roomId, 'One more');
      getMatrixService().roomResources.get(roomId)!.clearLLMSwitchError();
      await settled();
      await triggerEvent(viewport, 'wheel', { deltaY: -400 });
      viewport.scrollTop = 0;
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.dom('[data-test-unread-messages-button]').doesNotExist();

      await pickModel(FIRST);
      await waitFor(error);
      assert.false(isInView(), 'the reader stays where they are');
      await waitFor('[data-test-unread-messages-button]');
      assert
        .dom('[data-test-unread-messages-button]')
        .includesText('New below');
    });
  });
});

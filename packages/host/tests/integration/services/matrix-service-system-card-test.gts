import { getOwner } from '@ember/owner';
import {
  click,
  find,
  findAll,
  settled,
  waitFor,
  waitUntil,
  type RenderingTestContext,
} from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_SYSTEM_CARD_EVENT_TYPE,
} from '@cardstack/runtime-common/matrix-constants';

import OperatorMode from '@cardstack/host/components/operator-mode/container';
import ENV from '@cardstack/host/config/environment';
import RealmService from '@cardstack/host/services/realm';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmInfo,
  testRealmURL,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { MockClient } from '../../helpers/mock-matrix/_client';
import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }
}

module('Integration | services | matrix-service system card', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
  });

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
      }),
    );
  });

  // Loads a test holds and hasn't released yet. A test that fails before its
  // release would otherwise leave `settled()` waiting on the load at teardown.
  let heldLoads: (() => void)[] = [];
  hooks.afterEach(function () {
    heldLoads.forEach((release) => release());
    heldLoads = [];
  });

  // The mock client's own account-data read, put back after a test answers the
  // read of the user's system card choice.
  let readChoice: MockClient['getAccountDataFromServer'] | undefined;
  hooks.afterEach(function () {
    if (readChoice) {
      MockClient.prototype.getAccountDataFromServer = readChoice;
      readChoice = undefined;
    }
  });

  // Answers the boot's read of the user's system card choice with `answer`.
  function answerSystemCardChoiceWith(
    answer: () => Promise<{ id?: string } | null>,
  ) {
    let read = (readChoice ??= MockClient.prototype.getAccountDataFromServer);
    MockClient.prototype.getAccountDataFromServer = function (
      this: MockClient,
      eventType: string,
    ) {
      return eventType === APP_BOXEL_SYSTEM_CARD_EVENT_TYPE
        ? answer()
        : read.call(this, eventType as never);
    } as typeof read;
  }

  let chosenSystemCardId = `${testRealmURL}chosen-system-card`;

  // Holds the store's load of a system card, the environment's default unless
  // the test names another, until the test releases it, with a card unless it
  // names another result.
  function holdSystemCard(cardId = ENV.defaultSystemCardId!) {
    let store = getService('store');
    let get = store.get.bind(store);
    let release!: (card: unknown) => void;
    let held = new Promise((resolve) => (release = resolve));
    heldLoads.push(() => release(undefined));
    let requested = false;
    store.get = ((id: string) => {
      if (id !== cardId) {
        return get(id);
      }
      requested = true;
      return held;
    }) as typeof store.get;
    let skillFileId = `${testRealmURL}skills/my-skill/SKILL.md`;
    let card = {
      id: cardId,
      defaultSkillCards: [],
      defaultSkillFiles: [{ id: skillFileId }],
      modelConfigurations: [
        {
          id: `${cardId}#model`,
          modelId: 'anthropic/claude-sonnet-4.5',
          cardTitle: 'Claude Sonnet',
        },
      ],
    };
    return {
      release: (result: unknown = card) => release(result),
      card,
      skillFileId,
      get requested() {
        return requested;
      },
    };
  }

  let aMoment = () => new Promise((resolve) => setTimeout(resolve, 50));

  // What `promise` settles to, or 'timed out' if it takes longer than a test
  // should wait.
  async function orTimeout<T>(promise: Promise<T>): Promise<T | 'timed out'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<'timed out'>((resolve) => {
          timer = setTimeout(resolve, 5000, 'timed out');
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  test('the boot finishes while the system card is still loading', async function (assert) {
    let matrixService = getService('matrix-service');
    let { release, card } = holdSystemCard();

    let booted = matrixService.start().then(() => 'booted');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outcome = await Promise.race([
      booted,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 10_000, 'still booting');
      }),
    ]);
    clearTimeout(timer);
    assert.strictEqual(outcome, 'booted', 'the boot finishes');
    assert.strictEqual(
      matrixService.systemCard,
      undefined,
      'the card has not arrived when the boot finishes',
    );

    release();
    await booted;
    assert.strictEqual(
      await matrixService.systemCardReady(),
      card as never,
      'the card arrives after the boot',
    );
  });

  test('code that acts on the system card waits for it to load', async function (assert) {
    let matrixService = getService('matrix-service');
    let { release, skillFileId } = holdSystemCard();
    await matrixService.start();

    let skillsLoaded = false;
    let skills = matrixService.loadDefaultSkills().then((ids) => {
      skillsLoaded = true;
      return ids;
    });
    await aMoment();
    assert.false(skillsLoaded, 'the default skills wait for the card');

    release();
    assert.deepEqual(
      await skills,
      [skillFileId],
      "the default skills are the card's, not the fallback",
    );
  });

  test('a sign-out while the system card loads leaves no card behind', async function (assert) {
    let matrixService = getService('matrix-service');
    let { release } = holdSystemCard();
    await matrixService.start();

    matrixService.resetState();
    release();
    await aMoment();
    assert.strictEqual(
      await matrixService.systemCardReady(),
      undefined,
      'the signed-out session has no system card',
    );
  });

  test('a choice that syncs in while the boot reads account data is the card that loads', async function (assert) {
    let matrixService = getService('matrix-service');
    let answerRead!: (accountData: { id?: string } | null) => void;
    answerSystemCardChoiceWith(
      () => new Promise((resolve) => (answerRead = resolve)),
    );
    let defaultCard = holdSystemCard();
    let chosen = holdSystemCard(chosenSystemCardId);
    chosen.release();
    await matrixService.start();

    await matrixService.setUserSystemCard(chosenSystemCardId);
    await waitUntil(() => chosen.requested, { timeout: 5000 });
    answerRead(null);
    assert.strictEqual(
      await matrixService.systemCardReady(),
      chosen.card as never,
      'the synced choice is the active card',
    );
    await settled();
    assert.false(
      defaultCard.requested,
      "the boot's read, answered after the choice arrived, loads no card",
    );
  });

  test("the default card loads when the user's choice can't be read", async function (assert) {
    let matrixService = getService('matrix-service');
    answerSystemCardChoiceWith(() =>
      Promise.reject(new Error('account data is unavailable')),
    );
    let { release, card } = holdSystemCard();
    release();
    await matrixService.start();
    assert.strictEqual(
      await matrixService.systemCardReady(),
      card as never,
      'the default card is the active card',
    );
  });

  test('a failed read keeps the choice the session already has', async function (assert) {
    let matrixService = getService('matrix-service');
    let chosen = holdSystemCard(chosenSystemCardId);
    chosen.release();
    await matrixService.start();
    await matrixService.setUserSystemCard(chosenSystemCardId);
    assert.strictEqual(
      await matrixService.systemCardReady(),
      chosen.card as never,
      'the synced choice is the active card',
    );

    answerSystemCardChoiceWith(() =>
      Promise.reject(new Error('account data is unavailable')),
    );
    let defaultCard = holdSystemCard();
    await matrixService.start();
    assert.strictEqual(
      await orTimeout(matrixService.systemCardReady()),
      chosen.card as never,
      'the synced choice stays the active card',
    );
    assert.false(defaultCard.requested, 'the default card is not loaded');
  });

  test('a superseded load still waiting for its card holds nothing back', async function (assert) {
    let matrixService = getService('matrix-service');
    holdSystemCard();
    let chosen = holdSystemCard(chosenSystemCardId);
    chosen.release();
    await matrixService.start();

    await matrixService.setUserSystemCard(chosenSystemCardId);
    assert.strictEqual(
      await orTimeout(matrixService.systemCardReady()),
      chosen.card as never,
      "the chosen card is ready while the boot's load of the default waits",
    );
    await settled();
    assert.false(matrixService.isSystemCardLoading, 'no load is in flight');
  });

  test('a model picked from one card is configured from that card, not the active one', async function (assert) {
    let matrixService = getService('matrix-service');
    let modelId = 'anthropic/claude-sonnet-4.5';
    let active = holdSystemCard(chosenSystemCardId);
    active.release({
      ...active.card,
      modelConfigurations: [
        {
          id: 'active-config',
          modelId,
          toolsSupported: true,
          inputModalities: ['text', 'image'],
          reasoningEffort: 'high',
        },
      ],
    });
    await matrixService.start();
    await matrixService.setUserSystemCard(chosenSystemCardId);
    await matrixService.systemCardReady();

    let pickedFrom = {
      id: `${testRealmURL}picked-system-card`,
      modelConfigurations: [
        {
          id: 'picked-config',
          modelId,
          toolsSupported: false,
          inputModalities: ['text'],
          reasoningEffort: 'low',
        },
      ],
    };
    let roomId = mockMatrixUtils.createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'picked-card-room',
    });
    await matrixService.sendActiveLLMEvent(roomId, modelId, undefined, {
      systemCard: pickedFrom as never,
    });
    assert.deepEqual(
      mockMatrixUtils.getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, ''),
      {
        model: modelId,
        toolsSupported: false,
        reasoningEffort: 'low',
        inputModalities: ['text'],
      },
      'the event carries the configuration of the card the model was picked from',
    );
  });

  test('a model switch keeps the configuration of the card it was picked from when another card loads meanwhile', async function (assert) {
    let matrixService = getService('matrix-service');
    let modelId = 'test/uncurated-model';
    let picked = holdSystemCard(chosenSystemCardId);
    // The room starts on the card's first model, so the switch is to another.
    picked.release({
      ...picked.card,
      modelConfigurations: [
        { id: 'default-config', modelId: 'test/default-model' },
        { id: 'picked-config', modelId },
      ],
    });
    await matrixService.start();
    await matrixService.setUserSystemCard(chosenSystemCardId);
    await matrixService.systemCardReady();
    getService('operator-mode-state-service').restore({ stacks: [[]] });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        noop = () => {};
        <template><OperatorMode @onClose={{this.noop}} /></template>
      },
    );
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-settled]');
    let roomId = find('[data-test-room]')!.getAttribute('data-test-room')!;
    let roomResource = matrixService.roomResources.get(roomId)!;

    // Another card starts loading, and the switch starts while it loads.
    let otherId = `${testRealmURL}other-system-card`;
    let other = holdSystemCard(otherId);
    await matrixService.setUserSystemCard(otherId);
    await waitUntil(() => other.requested, { timeout: 5000 });
    let switched = roomResource.activateLLMTask.perform('picked-config');
    other.release({
      ...other.card,
      modelConfigurations: [
        {
          id: 'other-config',
          modelId,
          toolsSupported: true,
          inputModalities: ['text', 'image'],
          reasoningEffort: 'high',
        },
      ],
    });
    await switched;
    assert.deepEqual(
      mockMatrixUtils.getRoomState(roomId, APP_BOXEL_ACTIVE_LLM, ''),
      {
        model: modelId,
        toolsSupported: false,
        reasoningEffort: undefined,
        inputModalities: ['text'],
      },
      "the picked card leaves the model's configuration unset, so the card that loaded meanwhile fills none of it",
    );
  });

  test('the model picker is disabled while the system card loads', async function (assert) {
    let matrixService = getService('matrix-service');
    await matrixService.start();
    await matrixService.systemCardReady();
    getService('operator-mode-state-service').restore({ stacks: [[]] });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        noop = () => {};
        <template><OperatorMode @onClose={{this.noop}} /></template>
      },
    );
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-settled]');
    let picker = () =>
      find('[data-test-llm-select-selected]')?.closest<HTMLButtonElement>(
        '[data-test-pill-menu-button]',
      ) ?? null;
    assert.false(
      picker()?.disabled,
      "the picker is enabled once the boot's card load has ended",
    );

    let { release } = holdSystemCard();
    let booted = matrixService.start();
    await waitUntil(() => picker()?.disabled, { timeout: 5000 });
    assert.true(picker()?.disabled, 'the picker waits while the card loads');

    release(undefined);
    await booted;
    await settled();
    assert.false(picker()?.disabled, 'the picker is enabled once it loads');
  });

  test("an open model menu's options are disabled while the system card loads", async function (assert) {
    let matrixService = getService('matrix-service');
    await matrixService.start();
    await matrixService.systemCardReady();
    getService('operator-mode-state-service').restore({ stacks: [[]] });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        noop = () => {};
        <template><OperatorMode @onClose={{this.noop}} /></template>
      },
    );
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-settled]');
    await click('[data-test-llm-select-selected]');
    let options = () =>
      findAll('[data-test-llm-select-option-button]') as HTMLButtonElement[];
    assert.dom('[data-test-llm-select-option-button]').exists();
    assert.true(
      options().every((option) => !option.disabled),
      'the options are enabled once the card has loaded',
    );

    let chosen = holdSystemCard(chosenSystemCardId);
    await matrixService.setUserSystemCard(chosenSystemCardId);
    await waitUntil(
      () =>
        options().length > 0 && options().every((option) => option.disabled),
      { timeout: 5000 },
    );
    assert.true(
      options().every((option) => option.disabled),
      'the options wait while another card loads',
    );

    chosen.release();
    await settled();
    assert.dom('[data-test-llm-select-option-button]').exists();
    assert.true(
      options().every((option) => !option.disabled),
      "the new card's options are enabled once it loads",
    );
  });
});

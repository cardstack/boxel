import {
  click,
  fillIn,
  find,
  findAll,
  settled,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import { Deferred, ri } from '@cardstack/runtime-common';
import { APP_BOXEL_MESSAGE_MSGTYPE } from '@cardstack/runtime-common/matrix-constants';

import { isOffScreen } from '@cardstack/host/lib/workspace-list';
import type LocalPersistenceService from '@cardstack/host/services/local-persistence-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type RealmService from '@cardstack/host/services/realm';

import { percySnapshot, visitOperatorMode } from '../helpers';
import {
  realmURL,
  markHosted,
  markPublishable,
  nameFromTip,
  operatorModeState,
  overrideRealmInfo,
  ownedRealmURL,
  setupDashboardTest,
  setupMoreWorkspaces,
  sharedRealmURL,
} from '../helpers/dashboard';
import { setRecentCards } from '../helpers/recent-files-cards';

module('Acceptance | dashboard get started', function (hooks) {
  let mockMatrixUtils = setupDashboardTest(hooks);

  const GET_STARTED = '[data-test-get-started]';
  const BUTTON = '[data-test-get-started-button]';
  const TOGGLE = '[data-test-get-started-toggle]';

  // As `hasText` reads it: the count's markup breaks across lines.
  function countText() {
    return (find('[data-test-get-started-count]')?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stepDone(id: string) {
    return find(`[data-test-get-started-step="${id}"]`)?.getAttribute(
      'data-test-get-started-step-done',
    );
  }

  // Closes the dashboard and opens it again, which renders Get started
  // anew. The chooser's toggle is disabled with no stack open, so this sets
  // the state it toggles.
  async function reopenDashboard() {
    operatorModeState().workspaceChooserOpened = false;
    await settled();
    operatorModeState().workspaceChooserOpened = true;
    await waitFor('[data-test-dashboard-greeting]');
  }

  // Reopens the dashboard and waits for Get started to read its state, which
  // its button shows once it has.
  async function rerenderGetStarted() {
    await reopenDashboard();
    await waitFor(BUTTON);
  }

  // From no progress at all, as a new account starts.
  async function visitAsNewUser() {
    await visitOperatorMode({ workspaceChooserOpened: true });
    (getService('recent-cards-service') as any).resetState();
    await mockMatrixUtils.setDashboardStateFromAnotherDevice({});
    await settled();
    await reopenDashboard();
  }

  async function openSteps() {
    await click(BUTTON);
  }

  // Opens the AI panel from the ask step, which makes an empty session.
  async function openBoxelAiSession() {
    await click('[data-test-get-started-action="ask-ai"]');
    let matrixService = getService('matrix-service') as MatrixService;
    await waitUntil(() => matrixService.currentRoomId);
    await settled();
    return matrixService.currentRoomId!;
  }

  function sendMessage(roomId: string) {
    mockMatrixUtils.simulateRemoteMessage(roomId, '@testuser:localhost', {
      body: 'Make me a card for tracking tasks',
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
    });
  }

  test('a new account finds the steps closed, and the button opens them right after the header', async function (assert) {
    await visitAsNewUser();

    assert.dom(BUTTON).hasText('Get started');
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');
    assert.dom(GET_STARTED).doesNotExist();

    await openSteps();
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'true');
    assert.dom(GET_STARTED).exists();
    assert.dom('[data-test-get-started-count]').hasText('0 of 2 done');
    assert.deepEqual(
      findAll('[data-test-get-started-step]').map((el) =>
        el.getAttribute('data-test-get-started-step'),
      ),
      ['open-card', 'ask-ai'],
    );
    assert.dom('[data-test-get-started-step-done="true"]').doesNotExist();
    assert.strictEqual(
      find('[data-test-dashboard-greeting]')!.closest('header')!
        .nextElementSibling,
      find(GET_STARTED),
      'the steps open right after the header',
    );
  });

  test('the button closes the steps it opened', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    await click(BUTTON);
    assert.dom(GET_STARTED).doesNotExist();
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');
  });

  test('the minimize button folds the list to its progress and next step, and expands it again', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    (getService('recent-cards-service') as any).add(`${realmURL}index`);
    await settled();

    assert.strictEqual(nameFromTip(TOGGLE), 'Minimize steps');
    // The snapshots are of the whole dashboard, so its workspaces must have
    // loaded too.
    await waitFor('[data-test-workspace="Workspace A"]');
    assert.dom('[data-test-workspace-loading-indicator]').doesNotExist();
    await percySnapshot('Acceptance | dashboard get started | open steps');
    await click(TOGGLE);

    assert.dom(GET_STARTED).exists('the list stays open, folded');
    assert.dom('[data-test-get-started-step]').doesNotExist();
    assert.strictEqual(
      countText(),
      '1 of 2 done · Next: Ask Boxel AI Assistant to build something',
    );
    assert.strictEqual(nameFromTip(TOGGLE), 'Expand steps');
    assert.dom(TOGGLE).hasAttribute('aria-expanded', 'false');
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'true');
    // At 800px the card is narrower than 48rem, so the folded row stacks.
    await percySnapshot('Acceptance | dashboard get started | folded steps', {
      widths: [1280, 800],
    });

    await click(TOGGLE);
    assert.dom('[data-test-get-started-step]').exists({ count: 2 });
    assert.strictEqual(nameFromTip(TOGGLE), 'Minimize steps');
    assert.dom(TOGGLE).hasAttribute('aria-expanded', 'true');
  });

  test('reopened from the button, a folded list shows its steps again', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    await click('[data-test-get-started-toggle]');

    await click(BUTTON);
    await click(BUTTON);

    assert.dom('[data-test-get-started-step]').exists({ count: 2 });
  });

  test('a step done while the steps are open keeps them open', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      agentSetup: { claude: 1 },
    });
    await settled();

    assert.dom('[data-test-get-started-count]').hasText('1 of 2 done');
    assert.strictEqual(stepDone('agent'), 'true');
    assert.strictEqual(stepDone('open-card'), 'false');
  });

  test('the steps come back open, minimized, expanded or closed, as the user left them', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    (getService('recent-cards-service') as any).add(`${realmURL}index`);
    await settled();

    await rerenderGetStarted();
    assert.dom(GET_STARTED).exists('opened, the steps stay open');
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'true');
    assert.dom('[data-test-get-started-step]').exists({ count: 2 });
    assert.strictEqual(stepDone('open-card'), 'true');

    await click(TOGGLE);
    await rerenderGetStarted();
    assert.dom(GET_STARTED).exists();
    assert
      .dom('[data-test-get-started-step]')
      .doesNotExist('minimized, the steps stay minimized');
    assert.dom(TOGGLE).hasAttribute('aria-expanded', 'false');
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'true');

    await click(TOGGLE);
    await rerenderGetStarted();
    assert
      .dom('[data-test-get-started-step]')
      .exists({ count: 2 }, 'expanded again, the steps stay expanded');
    assert.dom(TOGGLE).hasAttribute('aria-expanded', 'true');

    await click(BUTTON);
    await rerenderGetStarted();
    assert.dom(GET_STARTED).doesNotExist('closed, the steps stay closed');
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');
  });

  test('minimized and then closed, the steps open expanded from the button when the dashboard renders again', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    await click(TOGGLE);
    await click(BUTTON);

    await rerenderGetStarted();
    assert.dom(GET_STARTED).doesNotExist();

    await openSteps();
    assert.dom('[data-test-get-started-step]').exists({ count: 2 });
    assert.dom(TOGGLE).hasAttribute('aria-expanded', 'true');
  });

  test('rendered again while a choice is still saving, the dashboard shows the steps as the user left them', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let matrixService = getService('matrix-service') as MatrixService;
    let update = matrixService.updateDashboardState;
    let save = new Deferred<void>();
    matrixService.updateDashboardState = async (change) => {
      await save.promise;
      return update.call(matrixService, change);
    };
    // settled() waits for the held save, so until it's released the test
    // waits with waitFor and leaves the click unawaited.
    let minimized = click(TOGGLE);
    try {
      await waitFor(`${TOGGLE}[aria-expanded="false"]`);
      // With no stack open, the index route opens the chooser again as soon
      // as it closes, before a poll can see the dashboard gone. A new Get
      // started shows the dashboard rendered again and read its state.
      let before = find(GET_STARTED);
      operatorModeState().workspaceChooserOpened = false;
      await waitUntil(() => {
        let current = find(GET_STARTED);
        return Boolean(current) && current !== before;
      });

      assert.notOk(
        (mockMatrixUtils.getDashboardState() as any).onboardingMinimized,
        'the save has not landed',
      );
      assert.dom(GET_STARTED).exists();
      assert
        .dom('[data-test-get-started-step]')
        .doesNotExist('the steps show minimized');
    } finally {
      matrixService.updateDashboardState = update;
      save.fulfill();
      await minimized;
    }

    assert.true(
      (mockMatrixUtils.getDashboardState() as any).onboardingMinimized,
    );
    assert.dom('[data-test-get-started-step]').doesNotExist();
  });

  test('steps stored open show from the first paint at login, without moving the focus or announcing anything', async function (assert) {
    mockMatrixUtils.setStoredDashboardState({
      onboardingOpen: true,
      onboardingMinimized: true,
    });
    // How the steps showed at each render that had the button.
    let paints: string[] = [];
    let observer = new MutationObserver(() => {
      if (!document.querySelector(BUTTON)) {
        return;
      }
      paints.push(
        document.querySelector('[data-test-get-started-step]')
          ? 'expanded'
          : document.querySelector(GET_STARTED)
            ? 'minimized'
            : 'closed',
      );
    });
    observer.observe(document.querySelector('#ember-testing')!, {
      childList: true,
      subtree: true,
    });
    try {
      await visitOperatorMode({ workspaceChooserOpened: true });
      await waitFor(BUTTON);
    } finally {
      observer.disconnect();
    }

    assert.deepEqual(
      [...new Set(paints)],
      ['minimized'],
      'no render shows the steps any other way first',
    );
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'true');
    assert.dom(BUTTON).isNotFocused();
    assert.notOk(
      find(GET_STARTED)!.contains(document.activeElement),
      'nothing in the steps takes the focus',
    );
    assert.dom('[data-test-get-started-error-announcement]').hasNoText();
  });

  test('at login, the dashboard gives a workspace focus only once the steps stored open have pushed it down', async function (assert) {
    mockMatrixUtils.setStoredDashboardState({ onboardingOpen: true });
    // Whether a render focused the dashboard before the steps showed above
    // the workspaces.
    let focusedBeforeSteps = false;
    let observer = new MutationObserver(() => {
      let dashboard = document.querySelector('[data-test-dashboard]');
      if (
        dashboard?.contains(document.activeElement) &&
        !document.querySelector(GET_STARTED)
      ) {
        focusedBeforeSteps = true;
      }
    });
    observer.observe(document.querySelector('#ember-testing')!, {
      childList: true,
      subtree: true,
    });
    try {
      await visitOperatorMode({ workspaceChooserOpened: true });
      await waitFor(GET_STARTED);
    } finally {
      observer.disconnect();
    }

    assert.false(
      focusedBeforeSteps,
      'nothing on the dashboard has focus until the steps show',
    );
    let workspace = find(
      '[data-test-workspace-button="Workspace A"]',
    ) as HTMLElement;
    assert.strictEqual(
      document.activeElement,
      isOffScreen(workspace) ? find('[data-test-dashboard]') : workspace,
      'the workspace has focus if it is still in view, and the dashboard holds it otherwise',
    );
  });

  test('a change made in another tab shows once the dashboard renders again, and a dismissal at once', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({});
    await settled();
    assert
      .dom(GET_STARTED)
      .exists('closed elsewhere, the steps stay open here meanwhile');

    await rerenderGetStarted();
    assert.dom(GET_STARTED).doesNotExist();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingOpen: true,
      onboardingMinimized: true,
    });
    await settled();
    assert
      .dom(GET_STARTED)
      .doesNotExist('opened elsewhere, the steps stay closed here meanwhile');
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');

    await rerenderGetStarted();
    assert.dom(GET_STARTED).exists();
    assert.dom('[data-test-get-started-step]').doesNotExist();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: true,
    });
    await settled();
    assert
      .dom(GET_STARTED)
      .doesNotExist('a dismissal elsewhere closes restored steps at once');

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: false,
    });
    await settled();
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');
    assert
      .dom(GET_STARTED)
      .doesNotExist('an undo made elsewhere leaves them closed');
  });

  test('after Dismiss and Undo, the steps are closed when the dashboard renders again, and open expanded', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    await click(TOGGLE);

    await click('[data-test-get-started-dismiss]');
    let stored = mockMatrixUtils.getDashboardState() as any;
    assert.notOk(stored.onboardingOpen, 'Dismiss clears the open steps');
    assert.notOk(stored.onboardingMinimized, 'and their minimized state');

    await click('[data-test-get-started-undo-dismiss]');
    await rerenderGetStarted();
    assert.dom(GET_STARTED).doesNotExist();
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');

    await openSteps();
    assert.dom('[data-test-get-started-step]').exists({ count: 2 });
  });

  test('a dismissal already stored wins over a choice saved after it', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    // Another tab's dismissal has reached the account, but not this tab.
    mockMatrixUtils.setStoredDashboardState({ onboardingDismissed: true });

    await click(TOGGLE);
    let stored = mockMatrixUtils.getDashboardState() as any;
    assert.true(stored.onboardingDismissed, 'the dismissal stands');
    assert.notOk(stored.onboardingOpen, 'the steps are not saved open over it');
    assert.notOk(stored.onboardingMinimized);
    assert.dom(GET_STARTED).doesNotExist('the dismissal closes the steps');
  });

  test('a choice that fails to save keeps the steps as the user left them without an error, and the stored state shows the next time the dashboard renders', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    mockMatrixUtils.setDashboardStateWriteError(new Error('offline'));

    await click(TOGGLE);
    assert
      .dom('[data-test-get-started-step]')
      .doesNotExist('the steps stay minimized');
    assert.dom(TOGGLE).hasAttribute('aria-expanded', 'false');
    assert
      .dom('[data-test-get-started-dismiss-error]')
      .doesNotExist('no error shows');
    assert
      .dom('[data-test-get-started-error-announcement]')
      .hasNoText('nothing is announced');

    mockMatrixUtils.setDashboardStateWriteError();
    await rerenderGetStarted();
    assert
      .dom('[data-test-get-started-step]')
      .exists({ count: 2 }, 'the stored state shows: open and expanded');
  });

  test('opening a card ticks its step, and a published workspace ticks none', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    (getService('recent-cards-service') as any).add(`${realmURL}index`);
    markPublishable(realmURL);
    markHosted(realmURL);
    await settled();

    assert.strictEqual(stepDone('open-card'), 'true');
    assert.strictEqual(stepDone('ask-ai'), 'false');
    assert.dom('[data-test-get-started-count]').hasText('1 of 2 done');
  });

  test('no step offers to publish a workspace, even with one that can be published', async function (assert) {
    await visitAsNewUser();
    markPublishable(realmURL);
    await settled();
    await openSteps();
    await waitFor('[data-test-get-started-action="open-card"]');

    assert.deepEqual(
      findAll('[data-test-get-started-action]').map((el) =>
        el.getAttribute('data-test-get-started-action'),
      ),
      ['open-card', 'ask-ai'],
    );
  });

  test('asking Boxel AI Assistant something ticks the ask step, and opening a session does not', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    assert.strictEqual(
      stepDone('ask-ai'),
      'false',
      'an empty session has not been asked anything',
    );

    sendMessage(roomId);
    await waitUntil(() => countText() === '1 of 2 done');

    assert.strictEqual(stepDone('ask-ai'), 'true');
  });

  test('a session the bot has renamed ticks the ask step, before any message loads', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    mockMatrixUtils.setRoomState(roomId, 'm.room.name', {
      name: 'Task tracker',
    });
    await waitUntil(() => countText() === '1 of 2 done');

    assert.strictEqual(stepDone('ask-ai'), 'true');
  });

  test('asking Boxel AI Assistant starts a session with a prompt to send', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;

    assert
      .dom(field)
      .hasValue(
        'Build me a card to track my reading list, with a title, author, status and rating for each book.',
      )
      .isFocused();
    let input = find(field) as HTMLTextAreaElement;
    assert.strictEqual(
      input.selectionStart,
      input.value.length,
      'the cursor is after the prompt',
    );
    assert.dom('[data-test-message-idx]').doesNotExist('nothing is sent');
    assert.strictEqual(stepDone('ask-ai'), 'false');
  });

  test('the prompt names the workspace the user was last in', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
      workspaceChooserOpened: true,
    });
    await mockMatrixUtils.setDashboardStateFromAnotherDevice({});
    await settled();
    await reopenDashboard();
    await openSteps();

    let roomId = await openBoxelAiSession();

    assert
      .dom(`[data-test-message-field="${roomId}"]`)
      .hasValue(
        'In Workspace A, build me a card to track my reading list, with a title, author, status and rating for each book.',
      );
  });

  module('with workspaces that could share a name', function (hooks) {
    setupMoreWorkspaces(hooks, mockMatrixUtils);

    async function openStepsInWorkspaceA(alsoNamedWorkspaceA?: string) {
      await visitOperatorMode({
        stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
        workspaceChooserOpened: true,
      });
      await mockMatrixUtils.setDashboardStateFromAnotherDevice({});
      if (alsoNamedWorkspaceA) {
        overrideRealmInfo(alsoNamedWorkspaceA, { name: 'Workspace A' });
      }
      await settled();
      await reopenDashboard();
      await openSteps();
    }

    function promptIn(roomId: string) {
      return (
        find(`[data-test-message-field="${roomId}"]`) as HTMLTextAreaElement
      ).value;
    }

    async function promptFromWorkspaceA(alsoNamedWorkspaceA?: string) {
      await openStepsInWorkspaceA(alsoNamedWorkspaceA);
      return promptIn(await openBoxelAiSession());
    }

    test('the prompt names a workspace no other shares a name with by its name alone', async function (assert) {
      assert.strictEqual(
        await promptFromWorkspaceA(),
        'In Workspace A, build me a card to track my reading list, with a title, author, status and rating for each book.',
      );
    });

    test('the prompt adds the address of a workspace that shares its name with another the user can edit', async function (assert) {
      assert.strictEqual(
        await promptFromWorkspaceA(ownedRealmURL),
        `In Workspace A (${realmURL}), build me a card to track my reading list, with a title, author, status and rating for each book.`,
      );
    });

    test('the prompt adds the address of a workspace that shares its name with one the user can only read', async function (assert) {
      assert.strictEqual(
        await promptFromWorkspaceA(sharedRealmURL),
        `In Workspace A (${realmURL}), build me a card to track my reading list, with a title, author, status and rating for each book.`,
      );
    });

    test('the prompt waits for the name of a workspace whose info is still loading', async function (assert) {
      await openStepsInWorkspaceA();

      // Workspace B's info is loading when the user asks Boxel AI. Its
      // request is held until released, and the info arrives named
      // Workspace A.
      let realm = getService('realm') as RealmService;
      let { virtualNetwork } = getService('network');
      let infoHeld = new Deferred<void>();
      const PASS_THROUGH = 'x-test-pass-through';
      let holdWorkspaceB = async (request: Request) => {
        let isInfo =
          request.url.endsWith('/_federated-info') ||
          request.url === `${ownedRealmURL}_info`;
        if (request.headers.has(PASS_THROUGH) || !isInfo) {
          return null;
        }
        let { realms } = JSON.parse(await request.clone().text()) as {
          realms: string[];
        };
        if (realms.length !== 1 || realms[0] !== ownedRealmURL) {
          return null;
        }
        await infoHeld.promise;
        let headers = new Headers(request.headers);
        headers.set(PASS_THROUGH, 'true');
        let response = await virtualNetwork.fetch(
          new Request(request.url, {
            method: request.method,
            headers,
            body: JSON.stringify({ realms }),
          }),
        );
        let body = await response.text();
        return new Response(body.replaceAll('Workspace B', 'Workspace A'), {
          status: response.status,
          headers: response.headers,
        });
      };
      virtualNetwork.mount(holdWorkspaceB, { prepend: true });
      realm.removeRealm(ownedRealmURL);
      try {
        let loading = realm.ensureRealmMeta(ownedRealmURL);
        assert.false(
          realm.isInfoLoaded(ri(ownedRealmURL)),
          "Workspace B's info is still loading",
        );

        // settled() waits for the held request, so the click stays unawaited
        // until it's released. One macrotask lets the click reach the action
        // first.
        let opened = click('[data-test-get-started-action="ask-ai"]');
        await new Promise((resolve) => setTimeout(resolve));
        infoHeld.fulfill();
        await opened;
        await loading;

        let matrixService = getService('matrix-service') as MatrixService;
        await waitUntil(() => matrixService.currentRoomId);
        await settled();
        assert.strictEqual(
          promptIn(matrixService.currentRoomId!),
          `In Workspace A (${realmURL}), build me a card to track my reading list, with a title, author, status and rating for each book.`,
        );
      } finally {
        infoHeld.fulfill();
        virtualNetwork.unmount(holdWorkspaceB);
      }
    });
  });

  test('asking again keeps what the user typed in the empty session, and focuses it', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;
    await fillIn(field, 'A card for my recipes');

    await click('[data-test-get-started-action="ask-ai"]');

    let matrixService = getService('matrix-service') as MatrixService;
    assert.strictEqual(
      matrixService.currentRoomId,
      roomId,
      'the empty session is reused',
    );
    assert.dom(field).hasValue('A card for my recipes').isFocused();
  });

  test("the prompt is saved as the draft and marked as the panel's, and an edit is saved", async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;
    let localPersistence = getService(
      'local-persistence-service',
    ) as LocalPersistenceService;
    let prompt = (find(field) as HTMLTextAreaElement).value;

    assert.strictEqual(
      localPersistence.getMessageDraft(roomId),
      prompt,
      'the prompt is saved',
    );
    assert.strictEqual(
      localPersistence.getFilledPrompt(roomId),
      prompt,
      "it is marked as the panel's",
    );

    await fillIn(field, 'A card for my recipes');

    assert.strictEqual(
      localPersistence.getMessageDraft(roomId),
      'A card for my recipes',
      'the edit is saved',
    );
  });

  test('asking again shows and keeps a draft another tab saved for the same session', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let localPersistence = getService(
      'local-persistence-service',
    ) as LocalPersistenceService;
    // Another tab reuses the same empty session and types into it.
    localPersistence.setMessageDraft(roomId, 'A card for my recipes');

    await click('[data-test-get-started-action="ask-ai"]');

    assert
      .dom(`[data-test-message-field="${roomId}"]`)
      .hasValue('A card for my recipes');
    assert.strictEqual(
      localPersistence.getMessageDraft(roomId),
      'A card for my recipes',
      "the other tab's draft is kept",
    );
  });

  test('asking again shows a draft another tab typed into a session this tab showed empty', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;
    let localPersistence = getService(
      'local-persistence-service',
    ) as LocalPersistenceService;
    await fillIn(field, '');
    // Another tab types into the same empty session.
    localPersistence.setMessageDraft(roomId, 'A card for my recipes');

    await click('[data-test-get-started-action="ask-ai"]');

    assert.dom(field).hasValue('A card for my recipes');
    assert.strictEqual(
      localPersistence.getMessageDraft(roomId),
      'A card for my recipes',
      "the other tab's draft is kept",
    );
  });

  test('asking again from another workspace after another tab cleared the prompt fills it for that workspace', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;
    let localPersistence = getService(
      'local-persistence-service',
    ) as LocalPersistenceService;
    // Another tab reuses the same empty session and clears the prompt.
    localPersistence.setMessageDraft(roomId, undefined);

    await operatorModeState().openWorkspace(realmURL);
    await settled();
    operatorModeState().workspaceChooserOpened = true;
    // The steps come back open, as the user left them.
    await waitFor('[data-test-get-started-action="ask-ai"]');
    await click('[data-test-get-started-action="ask-ai"]');

    assert
      .dom(field)
      .hasValue(
        'In Workspace A, build me a card to track my reading list, with a title, author, status and rating for each book.',
      );
  });

  test('asking again from another workspace renames the workspace in a prompt edited back to what the panel filled in', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;
    let prompt = (find(field) as HTMLTextAreaElement).value;
    await fillIn(field, `${prompt} More`);
    await fillIn(field, prompt);

    await operatorModeState().openWorkspace(realmURL);
    await settled();
    operatorModeState().workspaceChooserOpened = true;
    // The steps come back open, as the user left them.
    await waitFor('[data-test-get-started-action="ask-ai"]');
    await click('[data-test-get-started-action="ask-ai"]');

    assert
      .dom(field)
      .hasValue(
        'In Workspace A, build me a card to track my reading list, with a title, author, status and rating for each book.',
      );
  });

  test('asking again from another workspace renames the workspace in a prompt left unchanged', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    let field = `[data-test-message-field="${roomId}"]`;

    await operatorModeState().openWorkspace(realmURL);
    await settled();
    operatorModeState().workspaceChooserOpened = true;
    // The steps come back open, as the user left them.
    await waitFor('[data-test-get-started-action="ask-ai"]');
    await click('[data-test-get-started-action="ask-ai"]');

    let matrixService = getService('matrix-service') as MatrixService;
    assert.strictEqual(
      matrixService.currentRoomId,
      roomId,
      'the empty session is reused',
    );
    assert
      .dom(field)
      .hasValue(
        'In Workspace A, build me a card to track my reading list, with a title, author, status and rating for each book.',
      );
  });

  test('a session that fails to open leaves the prompt out of the older session', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    let roomId = await openBoxelAiSession();
    await fillIn(`[data-test-message-field="${roomId}"]`, '');
    sendMessage(roomId);
    await waitUntil(() => countText() === '1 of 2 done');

    // The mock server fails room creation while this element is on the page.
    let failRoomCreation = document.createElement('div');
    failRoomCreation.setAttribute('data-test-throw-room-error', '');
    document.body.append(failRoomCreation);
    try {
      await click('[data-test-get-started-action="ask-ai"]');
      await waitFor('[data-test-room-error]');
    } finally {
      failRoomCreation.remove();
    }

    let matrixService = getService('matrix-service') as MatrixService;
    assert.notOk(
      matrixService.getMessageToSend(roomId),
      'the older session gets no prompt',
    );
  });

  test('with every step done, the steps stay, each with its action, until dismissed', async function (assert) {
    await visitAsNewUser();
    assert.dom(BUTTON).hasAttribute('data-tone', 'primary');
    await openSteps();
    assert
      .dom('[data-test-get-started-action="ask-ai"]')
      .hasAttribute('data-appearance', 'outlined', 'an undone step stands out');

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      agent: 'claude',
      agentSetup: { claude: 1 },
    });
    (getService('recent-cards-service') as any).add(`${realmURL}index`);
    await settled();

    assert.dom('[data-test-get-started-count]').hasText('2 of 2 done');
    for (let id of ['open-card', 'agent']) {
      assert.strictEqual(stepDone(id), 'true', `${id} is done`);
      assert
        .dom(`[data-test-get-started-action="${id}"]`)
        .hasAttribute(
          'data-appearance',
          'plain',
          `${id} keeps a quieter action`,
        );
    }

    assert.notOk(
      (mockMatrixUtils.getDashboardState() as any).onboardingDismissed,
      'finishing does not dismiss it',
    );

    await click(BUTTON);
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');
    assert
      .dom(BUTTON)
      .hasAttribute('data-appearance', 'outlined', 'closed, it steps back');
    assert.dom(BUTTON).doesNotHaveAttribute('data-theme');

    await click(BUTTON);
    assert.dom(BUTTON).hasAttribute('data-appearance', 'accent');
    assert.dom(BUTTON).hasAttribute('data-theme', 'light');
    await click(BUTTON);

    // Replacing the stored state also clears the openedCard the card
    // opened above recorded.
    (getService('recent-cards-service') as any).resetState();
    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      agent: 'claude',
      agentSetup: {},
    });
    await settled();
    assert
      .dom(BUTTON)
      .hasAttribute(
        'data-appearance',
        'accent',
        'a step that reads as undone again calls for attention',
      );
    assert.dom(BUTTON).hasAttribute('data-tone', 'primary');
    assert.dom(BUTTON).hasAttribute('data-theme', 'light');
    await openSteps();
    assert.strictEqual(stepDone('open-card'), 'false');
    assert.strictEqual(stepDone('agent'), 'false');
    await click(BUTTON);

    await reopenDashboard();
    assert.dom(BUTTON).exists('still there after reopening');

    await openSteps();
    await click('[data-test-get-started-dismiss]');
    assert.dom(GET_STARTED).doesNotExist('only Dismiss hides it');
    assert.dom(BUTTON).doesNotExist();
    assert.dom('[data-test-get-started-undo-dismiss]').exists();
  });

  test('a Dismiss that fails to save keeps the list and says so', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    mockMatrixUtils.setDashboardStateWriteError(new Error('offline'));
    await click('[data-test-get-started-dismiss]');
    await waitFor('[data-test-get-started-dismiss-error]');
    mockMatrixUtils.setDashboardStateWriteError();

    assert.dom(GET_STARTED).exists('the list stays');
    assert
      .dom('[data-test-get-started-dismiss-error]')
      .hasText('Couldn’t dismiss. Try again.');
    assert
      .dom('[data-test-get-started-error-announcement]')
      .hasText('Couldn’t dismiss. Try again.', 'screen readers hear it');
    assert.dom('[data-test-get-started-dismissed]').doesNotExist();

    await click(BUTTON);
    await openSteps();
    assert
      .dom('[data-test-get-started-dismiss-error]')
      .doesNotExist('the error clears once the list closes');

    await click('[data-test-get-started-dismiss]');
    assert.dom('[data-test-get-started-dismiss-error]').doesNotExist();
    assert.dom('[data-test-get-started-dismissed]').exists('the retry saves');
    assert.dom('[data-test-get-started-error-announcement]').hasNoText();
  });

  test('a card opened in another browser ticks the open-card step', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    assert.strictEqual(stepDone('open-card'), 'false');

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      openedCard: true,
    });
    await settled();

    assert.strictEqual(stepDone('open-card'), 'true');
  });

  test('opening a card records it on the account', async function (assert) {
    await visitAsNewUser();

    (getService('recent-cards-service') as any).add(`${realmURL}index`);
    await settled();

    assert.true(
      (mockMatrixUtils.getDashboardState() as any).openedCard,
      'other browsers read it from there',
    );
  });

  test('a card opened after a failed recording records it', async function (assert) {
    await visitAsNewUser();
    let recentCards = getService('recent-cards-service') as any;

    mockMatrixUtils.setDashboardStateWriteError(new Error('offline'));
    recentCards.add(`${realmURL}index`);
    await settled();
    mockMatrixUtils.setDashboardStateWriteError();
    recentCards.add(`${realmURL}index`);
    await settled();

    assert.true((mockMatrixUtils.getDashboardState() as any).openedCard);
  });

  test('recording an opened card stops after two failed writes in a session', async function (assert) {
    await visitAsNewUser();
    let recentCards = getService('recent-cards-service') as any;

    mockMatrixUtils.setDashboardStateWriteError(new Error('offline'));
    recentCards.add(`${realmURL}index`);
    await settled();
    recentCards.add(`${realmURL}index`);
    await settled();
    mockMatrixUtils.setDashboardStateWriteError();
    recentCards.add(`${realmURL}index`);
    await settled();

    assert.notOk(
      (mockMatrixUtils.getDashboardState() as any)?.openedCard,
      'a homeserver rejecting writes is not asked again on every card opened',
    );
  });

  test('cards this browser opened before login tick the step here but are not recorded on the account', async function (assert) {
    setRecentCards([[`${realmURL}index`, Date.now()]]);
    await visitOperatorMode({ workspaceChooserOpened: true });
    await click(BUTTON);

    assert.strictEqual(stepDone('open-card'), 'true');
    assert.notOk(
      (mockMatrixUtils.getDashboardState() as any)?.openedCard,
      'the list may be another account’s',
    );
  });

  test('connecting an agent does not tick the open-card step', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      agent: 'claude',
      agentSetup: { claude: 1 },
    });
    await settled();

    assert.dom('[data-test-get-started-count]').hasText('1 of 2 done');
    assert.strictEqual(stepDone('open-card'), 'false');
  });

  test('picking a coding agent puts the agent step in place of the ask step', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      agent: 'codex',
    });
    await settled();

    assert.dom('[data-test-get-started-count]').hasText('0 of 2 done');
    assert.deepEqual(
      findAll('[data-test-get-started-step]').map((el) =>
        el.getAttribute('data-test-get-started-step'),
      ),
      ['open-card', 'agent'],
    );
    assert.strictEqual(stepDone('agent'), 'false');
  });

  test("the agent step's action shows the Agents section", async function (assert) {
    await visitAsNewUser();
    await openSteps();
    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      agent: 'codex',
    });
    await settled();

    await click('[data-test-get-started-action="agent"]');

    assert
      .dom('[data-test-section-rail-entry="agents"]')
      .hasAttribute('aria-current', 'location');
  });

  test('an Undo that fails to save keeps the note and says so', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    await click('[data-test-get-started-dismiss]');

    mockMatrixUtils.setDashboardStateWriteError(new Error('offline'));
    await click('[data-test-get-started-undo-dismiss]');
    await waitFor('[data-test-get-started-undo-error]');
    mockMatrixUtils.setDashboardStateWriteError();

    assert.dom('[data-test-get-started-dismissed]').exists('the note stays');
    assert
      .dom('[data-test-get-started-undo-error]')
      .hasText('Couldn’t undo. Try again.');
    assert
      .dom('[data-test-get-started-error-announcement]')
      .hasText('Couldn’t undo. Try again.', 'screen readers hear it');
    assert.dom(GET_STARTED).doesNotExist();

    await click('[data-test-get-started-undo-dismiss]');
    assert.dom('[data-test-get-started-undo-error]').doesNotExist();
    assert.dom(GET_STARTED).exists('the retry brings the list back');
    assert.dom('[data-test-get-started-error-announcement]').hasNoText();
  });

  test('a failed Dismiss leaves no error behind once another device dismisses and undoes', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    mockMatrixUtils.setDashboardStateWriteError(new Error('offline'));
    await click('[data-test-get-started-dismiss]');
    await waitFor('[data-test-get-started-dismiss-error]');
    mockMatrixUtils.setDashboardStateWriteError();
    assert.dom('[data-test-get-started-dismiss-error]').exists();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: true,
    });
    await settled();
    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: false,
    });
    await settled();
    await openSteps();

    assert.dom(GET_STARTED).exists();
    assert.dom('[data-test-get-started-dismiss-error]').doesNotExist();
  });

  test('Dismiss saves that and leaves a note whose Undo brings the list back', async function (assert) {
    await visitAsNewUser();
    await openSteps();

    await click('[data-test-get-started-dismiss]');

    let matrixService = getService('matrix-service') as MatrixService;
    assert.dom(GET_STARTED).doesNotExist();
    assert
      .dom('[data-test-get-started-dismissed]')
      .containsText('Get started won’t show again.');
    assert.true(matrixService.dashboardState.onboardingDismissed);
    assert
      .dom('[data-test-get-started-undo-dismiss]')
      .isFocused('focus moves to Undo, since Dismiss is gone');
    assert.dom(BUTTON).doesNotExist('dismissed, the button goes too');

    await click('[data-test-get-started-undo-dismiss]');

    assert.dom('[data-test-get-started-dismissed]').doesNotExist();
    assert.dom('[data-test-get-started-step]').exists({ count: 2 });
    assert.false(matrixService.dashboardState.onboardingDismissed);
    assert.dom(BUTTON).exists('Undo brings the button back');
    assert.dom('[data-test-get-started-dismiss]').isFocused();
  });

  test('an undo from another device clears the dismissed note', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    await click('[data-test-get-started-dismiss]');
    assert.dom('[data-test-get-started-dismissed]').exists();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: false,
    });
    await settled();

    assert.dom('[data-test-get-started-dismissed]').doesNotExist();
    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: true,
    });
    await settled();

    assert
      .dom('[data-test-get-started-dismissed]')
      .doesNotExist('a dismissal made elsewhere brings no note here');
  });

  test('a dismissal from another device hides the open steps and the button', async function (assert) {
    await visitAsNewUser();
    await openSteps();
    assert.dom(GET_STARTED).exists();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: true,
    });
    await settled();

    assert.dom(GET_STARTED).doesNotExist();
    assert.dom(BUTTON).doesNotExist();
    assert.dom('[data-test-get-started-dismissed]').doesNotExist();

    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: false,
    });
    await settled();

    assert.dom(BUTTON).hasAttribute('aria-expanded', 'false');
    assert
      .dom(GET_STARTED)
      .doesNotExist('an undo made elsewhere leaves the steps closed');
  });

  test('once dismissed, neither the steps nor the button show on open', async function (assert) {
    await visitAsNewUser();
    await mockMatrixUtils.setDashboardStateFromAnotherDevice({
      onboardingDismissed: true,
    });
    await settled();

    await reopenDashboard();

    assert.dom(GET_STARTED).doesNotExist();
    assert.dom(BUTTON).doesNotExist();
    assert.dom('[data-test-get-started-dismissed]').doesNotExist();
  });
});

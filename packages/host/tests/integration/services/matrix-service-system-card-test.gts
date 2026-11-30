import { getOwner } from '@ember/owner';
import {
  click,
  find,
  settled,
  waitFor,
  waitUntil,
  type RenderingTestContext,
} from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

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

  // Holds the store's load of the environment's default system card until the
  // test releases it, with a card unless it names another result.
  function holdDefaultSystemCard() {
    let defaultId = ENV.defaultSystemCardId!;
    let store = getService('store');
    let get = store.get.bind(store);
    let release!: (card: unknown) => void;
    let held = new Promise((resolve) => (release = resolve));
    heldLoads.push(() => release(undefined));
    store.get = ((id: string) =>
      id === defaultId ? held : get(id)) as typeof store.get;
    let skillFileId = `${testRealmURL}skills/my-skill/SKILL.md`;
    let card = {
      id: defaultId,
      defaultSkillCards: [],
      defaultSkillFiles: [{ id: skillFileId }],
      modelConfigurations: [],
    };
    return {
      release: (result: unknown = card) => release(result),
      card,
      skillFileId,
    };
  }

  let aMoment = () => new Promise((resolve) => setTimeout(resolve, 50));

  test('the boot finishes while the system card is still loading', async function (assert) {
    let matrixService = getService('matrix-service');
    let { release, card } = holdDefaultSystemCard();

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
    let { release, skillFileId } = holdDefaultSystemCard();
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
    let { release } = holdDefaultSystemCard();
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

    let { release } = holdDefaultSystemCard();
    let booted = matrixService.start();
    await waitUntil(() => picker()?.disabled, { timeout: 5000 });
    assert.true(picker()?.disabled, 'the picker waits while the card loads');

    release(undefined);
    await booted;
    await settled();
    assert.false(picker()?.disabled, 'the picker is enabled once it loads');
  });
});

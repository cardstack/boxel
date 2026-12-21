import { click, find, findAll, settled, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  setupLocalIndexing,
  setupAcceptanceTestRealm,
  testRealmURL,
  setupAuthEndpoints,
  setupUserSubscription,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  realmConfigCardJSON,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

const DIALOG = '[data-test-path-specifier-browse-dialog]';
const entry = (id: string) => `[data-test-realm-path-entry="${id}"]`;

// Presses Escape on an element in the browser, and reports whether anything
// prevented its default. A synthetic key press has no default action, so when
// nothing prevented it, this fires the dialog's `cancel` as the platform
// would.
async function pressEscape(element: Element): Promise<boolean> {
  let event = new KeyboardEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  element.dispatchEvent(event);
  if (!event.defaultPrevented) {
    find(DIALOG)!.dispatchEvent(new Event('cancel', { cancelable: true }));
  }
  await settled();
  return event.defaultPrevented;
}

module('Acceptance | path specifier browser', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  let { createAndJoinRoom } = mockMatrixUtils;

  hooks.beforeEach(async function () {
    createAndJoinRoom({ sender: '@testuser:localhost', name: 'room-test' });
    setupUserSubscription();
    setupAuthEndpoints();

    let loader = getService('loader-service').loader;
    let { field, contains, linksTo, CardDef, Component } = await loader.import<
      typeof import('@cardstack/base/card-api')
    >('@cardstack/base/card-api');
    let { default: PathSpecifierField } = await loader.import<
      typeof import('@cardstack/base/path-specifier')
    >('@cardstack/base/path-specifier');

    class Site extends CardDef {
      static displayName = 'Site';
      @field paths = contains(PathSpecifierField);
      // Shows its paths when embedded, as a policy's rules do.
      static embedded = class Embedded extends Component<typeof this> {
        <template><@fields.paths /></template>
      };
    }
    class Holder extends CardDef {
      static displayName = 'Holder';
      @field site = linksTo(Site);
      static isolated = class Isolated extends Component<typeof this> {
        <template><@fields.site @format='embedded' /></template>
      };
    }

    let site = new Site({ paths: ['blog/'] });
    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'realm.json': realmConfigCardJSON({ name: 'Test Realm' }),
        'site.gts': { Site, Holder },
        'site.json': site,
        'holder.json': new Holder({ site }),
        'blog/post-1.txt': 'A post.',
      },
    });
  });

  test('Escape in the browser closes it, and the card stays in edit mode', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}site`, format: 'edit' }]],
    });
    await click('[data-test-path-specifier-browse]');
    await waitFor(entry('blog/'));

    let prevented = await pressEscape(find('[data-tree-id="blog/"]')!);
    assert.false(prevented, 'nothing outside the dialog takes the Escape');
    assert.dom(DIALOG).doesNotHaveAttribute('open', 'the dialog closed');
    assert
      .dom('[data-test-card-format="edit"]')
      .exists('the card is still in edit mode');
  });

  test('Escape in the browser from the view leaves the card open', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}site`, format: 'isolated' }]],
    });
    await click('[data-test-path-specifier-show-in-realm]');
    await waitFor(entry('blog/'));

    let prevented = await pressEscape(find('[data-tree-id="blog/"]')!);
    assert.false(prevented, 'nothing outside the dialog takes the Escape');
    assert.dom(DIALOG).doesNotHaveAttribute('open', 'the dialog closed');
    assert.dom(`[data-test-stack-card="${testRealmURL}site"]`).exists();
  });

  test('clicks on the browser in a linked card do not open that card', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}holder`, format: 'isolated' }]],
    });
    await waitFor('[data-test-path-specifier-show-in-realm]');
    await click('[data-test-path-specifier-show-in-realm]');
    await waitFor(entry('blog/'));
    await click(entry('blog/'));
    await click('[data-test-path-specifier-browse-close]');

    assert.strictEqual(
      findAll('[data-test-stack-card]').length,
      1,
      'only the card holding the link is open',
    );
    assert.dom(`[data-test-stack-card="${testRealmURL}holder"]`).exists();
  });
});

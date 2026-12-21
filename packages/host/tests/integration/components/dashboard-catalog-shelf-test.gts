import {
  find,
  focus,
  render,
  settled,
  triggerEvent,
  triggerKeyEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import GlimmerComponent from '@glimmer/component';

import {
  CardDef,
  contains,
  field,
  linksToMany,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import Dashboard from '@cardstack/host/components/operator-mode/dashboard';
import CatalogShelf, {
  CatalogShelfStories,
} from '@cardstack/host/components/operator-mode/dashboard/catalog-shelf';
import KeyboardCursor from '@cardstack/host/components/operator-mode/dashboard/keyboard-cursor';
import DashboardSections from '@cardstack/host/components/operator-mode/dashboard/sections';
import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';

import {
  realmConfigCardJSON,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  skillsRealmURL,
  testRealmURL,
  testRRI,
} from '../../helpers';
import {
  clickScopeOption,
  markHosted,
  pressKey,
} from '../../helpers/dashboard';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

const catalogRealmURL = 'http://test-realm/catalog/';
const wineCellar = `${catalogRealmURL}AppListing/wine-cellar`;
const recipeBox = `${catalogRealmURL}AppListing/recipe-box`;
const thumbnail =
  "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>";

function listingJSON(name: string) {
  return {
    data: {
      attributes: {
        name,
        summary: `Keep track of your ${name.toLowerCase()}.`,
        cardInfo: { cardThumbnailURL: thumbnail },
      },
      meta: {
        adoptsFrom: { module: '../listing', name: 'AppListing' },
      },
    },
  };
}

// The shelf's searches, told apart by what each asks for.
type ShelfSearch = 'index' | 'others' | 'featured' | 'art';

function shelfSearchOf(body: {
  cardUrls?: string[];
  filter?: unknown;
  fields?: { entry?: string[] };
}): ShelfSearch | undefined {
  let entry = body.fields?.entry ?? [];
  if (entry.includes('item.featured')) {
    return 'index';
  }
  if (JSON.stringify(body.filter ?? {}).includes('isolated')) {
    return 'art';
  }
  if (entry.includes('item.examples')) {
    return body.cardUrls ? 'featured' : 'others';
  }
  return undefined;
}

// Takes the server's catalogs out of the Catalogs section, so it has no
// tiles.
function removeCatalogTiles() {
  let realmServer = getService('realm-server') as any;
  for (let i = realmServer.availableRealms.length - 1; i >= 0; i--) {
    if (realmServer.availableRealms[i].type === 'catalog') {
      realmServer.availableRealms.splice(i, 1);
    }
  }
}

// The shelf on its own, with a cursor that marks no story, so none takes
// focus.
class ShelfOf extends GlimmerComponent<{ Args: { realmURL: string } }> {
  stories = new CatalogShelfStories(this, () => this.args.realmURL);
  cursor = new KeyboardCursor({
    keys: () => [],
    defaultIndex: () => 0,
    isSettling: () => true,
  });

  <template>
    <CatalogShelf
      @stories={{this.stories}}
      @navBase={{0}}
      @cursor={{this.cursor}}
    />
  </template>
}

// The shelf's stories are stops in the keyboard cursor's walk, between the
// workspaces and the catalog tiles, as they are on the page.
module('Integration | dashboard | catalog shelf', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(async function () {
    class AppListing extends CardDef {
      @field name = contains(StringField);
      @field summary = contains(StringField);
    }
    class CatalogIndex extends CardDef {
      @field featured = linksToMany(AppListing);
    }

    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: catalogRealmURL,
      permissions: { '*': ['read'] },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Catalog' }),
        'listing.gts': { AppListing, CatalogIndex },
        'index.json': {
          data: {
            relationships: {
              'featured.0': { links: { self: './AppListing/wine-cellar' } },
              'featured.1': { links: { self: './AppListing/recipe-box' } },
            },
            meta: {
              adoptsFrom: { module: './listing', name: 'CatalogIndex' },
            },
          },
        },
        'AppListing/wine-cellar.json': listingJSON('Wine Cellar'),
        'AppListing/recipe-box.json': listingJSON('Recipe Box'),
      },
    });
    // The realm server lists it as the one catalog.
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: skillsRealmURL,
      permissions: { '*': ['read'] },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Boxel Skills' }),
      },
    });
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      permissions: {
        '@testuser:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Workspace A' }),
      },
    });

    let sections = new DashboardSections();
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Dashboard
            @sections={{sections}}
            @catalogRealmURL={{catalogRealmURL}}
          />
        </template>
      },
    );
    await waitFor(`[data-test-catalog-story="${recipeBox}"]`);
    await waitFor('[data-test-catalog-list] [data-test-workspace]');
  });

  test('the arrow keys walk the stories between the workspaces and the catalog tiles', async function (assert) {
    await focus('[data-test-workspace-button="Workspace A"]');
    // The first arrow key only shows the cursor.
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-story-selected]')
      .hasAttribute(
        'data-test-catalog-story-selected',
        'Wine Cellar',
        'after the last workspace comes the first story',
      );
    assert
      .dom(
        `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-open]`,
      )
      .isFocused();

    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-story-selected]')
      .hasAttribute('data-test-catalog-story-selected', 'Recipe Box');

    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-story-selected]')
      .doesNotExist('the last story gives way to the catalogs');
    assert
      .dom('[data-test-catalog-list] [data-test-workspace-selected]')
      .exists('after the stories come the catalog tiles');

    await pressKey('ArrowLeft');
    await pressKey('ArrowLeft');
    await pressKey('ArrowLeft');
    assert
      .dom('[data-test-workspace-selected="Workspace A"]')
      .exists('back past the stories to the workspace');
  });

  test("the cursor's ring marks its story until a pointer press", async function (assert) {
    await focus('[data-test-workspace-button="Workspace A"]');
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-story-ring]')
      .hasAttribute('data-test-catalog-story-ring', 'Wine Cellar');

    await triggerEvent('[data-test-dashboard]', 'pointerup');
    assert.dom('[data-test-catalog-story-ring]').doesNotExist();
    assert
      .dom('[data-test-catalog-story-selected]')
      .hasAttribute(
        'data-test-catalog-story-selected',
        'Wine Cellar',
        'the cursor stays on the story',
      );
  });

  test('arrowing onto a story below the fold brings the whole story into view', async function (assert) {
    let scroller = find('[data-test-dashboard-scroller]') as HTMLElement;
    let story = find(
      `[data-test-catalog-story="${wineCellar}"]`,
    ) as HTMLElement;
    // Items scrolled into view land below the frosted band at the top, with
    // room around them for the cursor's ring.
    let band = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
    let margin = parseFloat(getComputedStyle(story).scrollMarginBottom) || 0;
    // Room for one story below the band, with the shelf starting below it.
    scroller.style.height = `${band + story.offsetHeight + 2 * margin + 16}px`;
    scroller.scrollTop = 0;
    assert.ok(
      story.getBoundingClientRect().bottom >
        scroller.getBoundingClientRect().bottom,
      'the story starts below the fold',
    );

    await focus('[data-test-workspace-button="Workspace A"]');
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    assert
      .dom(
        `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-open]`,
      )
      .isFocused();

    let shown = scroller.getBoundingClientRect();
    // The runner may draw the app scaled down; the band is in CSS pixels.
    let scale = shown.height / scroller.offsetHeight || 1;
    let { top, bottom } = story.getBoundingClientRect();
    assert.ok(
      top >= shown.top + band * scale - 1,
      `the story's top clears the band (story ${top}, scroller ${shown.top}, band ${band * scale})`,
    );
    // The cursor's ring (`--dashboard-ring`) stands 2px outside the story.
    let ring = 2;
    assert.ok(
      bottom + ring * scale <= shown.bottom + 0.5,
      `its picture, buttons and ring are in view (story ${bottom}, scroller ${shown.bottom})`,
    );
  });

  test('Down treats the stories as one row when their headlines sit at different heights', async function (assert) {
    let first = find(
      `[data-test-catalog-story="${wineCellar}"]`,
    ) as HTMLElement;
    let second = find(
      `[data-test-catalog-story="${recipeBox}"]`,
    ) as HTMLElement;
    assert.strictEqual(
      Math.round(first.getBoundingClientRect().top),
      Math.round(second.getBoundingClientRect().top),
      'the stories share a row',
    );
    // As a longer eyebrow that wraps would.
    second.querySelector<HTMLElement>(
      '[data-test-catalog-story-open]',
    )!.style.marginBlockStart = '3rem';

    await focus('[data-test-workspace-button="Workspace A"]');
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-story-selected]')
      .hasAttribute('data-test-catalog-story-selected', 'Wine Cellar');

    await pressKey('ArrowDown');
    assert
      .dom('[data-test-catalog-story-selected]')
      .doesNotExist('Down leaves the row of stories');
    assert
      .dom('[data-test-catalog-list] [data-test-workspace-selected]')
      .exists('for the catalog tiles below it');
  });

  test('Hosted takes the stories out of the walk along with the shelf', async function (assert) {
    markHosted(testRealmURL);
    markHosted(skillsRealmURL);
    await clickScopeOption('hosted');
    assert.dom('[data-test-catalog-shelf]').doesNotExist();

    await focus('[data-test-workspace-button="Workspace A"]');
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-list] [data-test-workspace-selected]')
      .exists('after the last workspace comes the first catalog tile');
  });

  test('Enter opens the story the cursor is on', async function (assert) {
    await focus('[data-test-workspace-button="Workspace A"]');
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    await pressKey('ArrowRight');
    assert
      .dom('[data-test-catalog-story-selected]')
      .hasAttribute('data-test-catalog-story-selected', 'Recipe Box');

    await triggerKeyEvent(
      `[data-test-catalog-story="${recipeBox}"] [data-test-catalog-story-open]`,
      'keydown',
      'Enter',
    );

    let operatorModeState = getService(
      'operator-mode-state-service',
    ) as OperatorModeStateService;
    assert.deepEqual(
      operatorModeState.topMostStackItems().map(({ id }) => id),
      [recipeBox],
      'the listing opens',
    );
  });

  test('focus on a story moves the cursor to it', async function (assert) {
    await focus(
      `[data-test-catalog-story="${recipeBox}"] [data-test-catalog-story-action]`,
    );
    assert
      .dom('[data-test-catalog-story-selected]')
      .hasAttribute(
        'data-test-catalog-story-selected',
        'Recipe Box',
        "focus on a story's own button selects the story",
      );
  });

  test('with no catalog tiles, Catalogs says it is empty only once the shelf is gone', async function (assert) {
    removeCatalogTiles();
    await settled();

    assert.dom('[data-test-catalog-list]').doesNotExist();
    assert.dom('[data-test-catalog-shelf]').exists();
    assert
      .dom('[data-test-catalog-empty]')
      .doesNotExist('the shelf fills the section');

    await clickScopeOption('hosted');

    assert.dom('[data-test-catalog-shelf]').doesNotExist();
    assert
      .dom('[data-test-catalog-empty]')
      .hasText('No catalogs yet. Switch to All to add one.');
  });
});

// A catalog realm with no listings leaves the shelf with no stories.
module(
  'Integration | dashboard | catalog shelf with no stories',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
      autostart: true,
    });

    hooks.beforeEach(async function () {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        permissions: {
          '@testuser:localhost': ['read', 'write', 'realm-owner'],
        },
        contents: {
          'realm.json': realmConfigCardJSON({ name: 'Workspace A' }),
        },
      });
    });

    test('with no catalog tiles, Catalogs says it is empty', async function (assert) {
      let sections = new DashboardSections();
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template>
            <Dashboard
              @sections={{sections}}
              @catalogRealmURL={{testRealmURL}}
            />
          </template>
        },
      );
      removeCatalogTiles();
      await waitFor('[data-test-catalog-empty]');

      assert.dom('[data-test-catalog-shelf]').doesNotExist();
      assert.dom('[data-test-catalog-shelf-pending]').doesNotExist();
      assert
        .dom('[data-test-catalog-empty]')
        .hasText('No catalogs yet. Add public realms with the gear.');
    });
  },
);

// What the shelf asks the catalog for, and when.
module('Integration | dashboard | catalog shelf loading', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(async function () {
    class Listing extends CardDef {
      static displayName = 'Listing';
      @field name = contains(StringField);
      @field summary = contains(StringField);
      @field examples = linksToMany(() => CardDef);
    }
    class CatalogIndex extends CardDef {
      static displayName = 'Catalog Index';
      @field featured = linksToMany(() => Listing);
    }

    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealmURL,
      contents: {
        'listing.gts': { Listing },
        'catalog-index.gts': { CatalogIndex },
        'examples/cellar.json': {
          data: {
            attributes: { cardInfo: { name: 'Cellar' } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        },
        'listings/wine-cellar.json': {
          data: {
            attributes: {
              name: 'Wine Cellar',
              summary: 'Track the bottles you keep.',
              cardInfo: { cardThumbnailURL: thumbnail },
            },
            relationships: {
              'examples.0': { links: { self: '../examples/cellar' } },
            },
            meta: {
              adoptsFrom: { module: testRRI('listing'), name: 'Listing' },
            },
          },
        },
        'index.json': {
          data: {
            relationships: {
              'featured.0': { links: { self: './listings/wine-cellar' } },
            },
            meta: {
              adoptsFrom: {
                module: testRRI('catalog-index'),
                name: 'CatalogIndex',
              },
            },
          },
        },
      },
    });
  });

  // Records each shelf search as it is sent, and holds the one named back
  // until stopped, so a test can see what goes out while it waits.
  function watchShelfSearches(hold?: ShelfSearch) {
    let network = getService('network') as NetworkService;
    let sent = new Set<ShelfSearch>();
    let release = () => {};
    let held = new Promise<void>((resolve) => (release = resolve));
    let spy = async (request: Request) => {
      if (!new URL(request.url).pathname.endsWith('/_federated-search')) {
        return null;
      }
      let search = shelfSearchOf(await request.clone().json());
      if (search) {
        sent.add(search);
        if (search === hold) {
          await held;
        }
      }
      return null;
    };
    network.virtualNetwork.mount(spy, { prepend: true });
    return {
      sent,
      stop() {
        release();
        network.virtualNetwork.unmount(spy);
      },
    };
  }

  test('with no catalog tiles, Catalogs has no empty text while the shelf holds its place', async function (assert) {
    // A catalog no other test answers for, so no remembered stories end the
    // shelf's wait.
    let pendingCatalogURL = `${testRealmURL}pending-catalog/`;
    let searches = watchShelfSearches('index');
    let sections = new DashboardSections();
    let rendered = renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Dashboard
            @sections={{sections}}
            @catalogRealmURL={{pendingCatalogURL}}
          />
        </template>
      },
    );
    try {
      await waitFor('[data-test-catalog-shelf-pending]');
      removeCatalogTiles();
      await waitUntil(() => !find('[data-test-catalog-list]'));

      assert.dom('[data-test-catalog-list]').doesNotExist();
      assert.dom('[data-test-catalog-shelf-pending]').exists();
      assert
        .dom('[data-test-catalog-empty]')
        .doesNotExist('the pending shelf fills the section');
    } finally {
      searches.stop();
      await rendered;
    }
  });

  test('asks for the other listings without waiting for the index card', async function (assert) {
    let searches = watchShelfSearches('index');
    let rendered = render(
      <template><ShelfOf @realmURL={{testRealmURL}} /></template>,
    );
    try {
      await waitUntil(() => searches.sent.has('others'));
      assert.true(
        searches.sent.has('others'),
        'the other listings are asked for while the index card is unanswered',
      );
    } finally {
      searches.stop();
      await rendered;
    }
  });

  test('asks for the featured listings without waiting for the other listings', async function (assert) {
    let searches = watchShelfSearches('others');
    let rendered = render(
      <template><ShelfOf @realmURL={{testRealmURL}} /></template>,
    );
    try {
      await waitUntil(() => searches.sent.has('featured'));
      assert.true(
        searches.sent.has('featured'),
        'the featured listings are asked for while the other listings are unanswered',
      );
    } finally {
      searches.stop();
      await rendered;
    }
  });

  test('asks for story art as soon as it renders when the shelf starts on screen', async function (assert) {
    let searches = watchShelfSearches();
    try {
      await render(
        <template>
          <div data-dashboard-scroller>
            <ShelfOf @realmURL={{testRealmURL}} />
          </div>
        </template>,
      );
      assert.true(
        searches.sent.has('art'),
        'the art is asked for by the time rendering settles',
      );
    } finally {
      searches.stop();
    }
  });

  test('asks for story art only once the shelf comes near the screen', async function (assert) {
    let searches = watchShelfSearches();
    try {
      await render(
        <template>
          {{! template-lint-disable no-inline-styles }}
          <div
            style='height: 300px; overflow-y: auto;'
            data-dashboard-scroller
            data-test-scroller
          >
            <div style='height: 3000px;'></div>
            <ShelfOf @realmURL={{testRealmURL}} />
          </div>
        </template>,
      );
      await waitFor('[data-test-catalog-story]');
      await settled();
      assert.false(
        searches.sent.has('art'),
        'no art is asked for while the shelf is far below the screen',
      );
      assert
        .dom('[data-test-catalog-story-thumbnail]')
        .exists('the story shows its thumbnail meanwhile');

      // The shelf stays half a screen below what the scroller shows.
      find('[data-test-scroller]')!.scrollTop = 2550;
      await waitUntil(() => searches.sent.has('art'));
      assert.true(
        searches.sent.has('art'),
        'the art is asked for once the shelf is near the screen',
      );
    } finally {
      searches.stop();
    }
  });
});

import { click, findAll, waitFor } from '@ember/test-helpers';

import { module, test } from 'qunit';

import {
  setupAcceptanceTestRealm,
  visitOperatorMode,
  realmConfigCardJSON,
} from '../helpers';
import { setupCatalogRealm } from '../helpers/catalog-realm';
import { operatorModeState, setupDashboardTest } from '../helpers/dashboard';

const thumbnail =
  "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>";

// The catalog's listing definitions, where the shelf looks for listings.
const listingSource = `
  import { CardDef, contains, field, linksToMany } from '@cardstack/base/card-api';
  import StringField from '@cardstack/base/string';

  export class Listing extends CardDef {
    static displayName = 'Listing';
    @field name = contains(StringField);
    @field summary = contains(StringField);
    @field examples = linksToMany(() => CardDef);
  }
  export class AppListing extends Listing {
    static displayName = 'App Listing';
  }
  export class CardListing extends Listing {
    static displayName = 'Card Listing';
  }
`;

const catalogIndexSource = `
  import { CardDef, field, linksToMany } from '@cardstack/base/card-api';
  import { Listing } from './catalog-app/listing/listing';

  export class CatalogIndex extends CardDef {
    static displayName = 'Catalog Index';
    @field featured = linksToMany(() => Listing);
  }
`;

const cellarSource = `
  import { CardDef, Component } from '@cardstack/base/card-api';

  export class Cellar extends CardDef {
    static displayName = 'Cellar';
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <p data-test-cellar>A cellar of forty bottles</p>
      </template>
    };
  }
`;

function listingJSON(
  kind: 'AppListing' | 'CardListing',
  name: string,
  {
    withThumbnail = true,
    example,
  }: { withThumbnail?: boolean; example?: string } = {},
) {
  return {
    data: {
      attributes: {
        name,
        summary: `Keep track of your ${name.toLowerCase()}.`,
        cardInfo: withThumbnail ? { cardThumbnailURL: thumbnail } : {},
      },
      relationships: example
        ? { 'examples.0': { links: { self: example } } }
        : {},
      meta: {
        adoptsFrom: {
          module: '@cardstack/catalog/catalog-app/listing/listing',
          name: kind,
        },
      },
    },
  };
}

module('Acceptance | dashboard catalog shelf', function (hooks) {
  let mockMatrixUtils = setupDashboardTest(hooks);
  let catalog = setupCatalogRealm(hooks);

  let wineCellar: string;
  let recipeBox: string;
  let artGallery: string;
  let cellar: string;

  hooks.beforeEach(async function () {
    wineCellar = `${catalog.url}listings/wine-cellar`;
    recipeBox = `${catalog.url}listings/recipe-box`;
    artGallery = `${catalog.url}listings/art-gallery`;
    cellar = `${catalog.url}examples/cellar`;

    await setupAcceptanceTestRealm({
      realmURL: catalog.url,
      mockMatrixUtils,
      permissions: { '*': ['read'] },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Catalog' }),
        'catalog-app/listing/listing.gts': listingSource,
        'catalog-index.gts': catalogIndexSource,
        'cellar.gts': cellarSource,
        'examples/cellar.json': {
          data: {
            meta: { adoptsFrom: { module: '../cellar', name: 'Cellar' } },
          },
        },
        // Featured in the reverse of their names' order, so the order on the
        // shelf can only be the index card's.
        'index.json': {
          data: {
            relationships: {
              'featured.0': { links: { self: './listings/wine-cellar' } },
              'featured.1': { links: { self: './listings/recipe-box' } },
            },
            meta: {
              adoptsFrom: { module: './catalog-index', name: 'CatalogIndex' },
            },
          },
        },
        'listings/wine-cellar.json': listingJSON('AppListing', 'Wine Cellar', {
          example: '../examples/cellar',
        }),
        'listings/recipe-box.json': listingJSON('AppListing', 'Recipe Box'),
        'listings/art-gallery.json': listingJSON('CardListing', 'Art Gallery'),
        // Nothing to show while its art loads, so it stays off the shelf.
        'listings/book-club.json': listingJSON('CardListing', 'Book Club', {
          withThumbnail: false,
        }),
      },
    });
  });

  // The card a story opens sits over its catalog's index card.
  function openedStacks() {
    return operatorModeState().state.stacks.map((stack) =>
      stack.map((item) => item.id),
    );
  }

  async function visitShelf() {
    await visitOperatorMode({ workspaceChooserOpened: true });
    await waitFor(`[data-test-catalog-story="${artGallery}"]`);
  }

  test('the featured listings lead in the catalog’s order, then other listings follow', async function (assert) {
    await visitShelf();

    assert.deepEqual(
      findAll('[data-test-catalog-story]').map((story) =>
        story.getAttribute('data-test-catalog-story'),
      ),
      [wineCellar, recipeBox, artGallery],
    );
    assert
      .dom(`[data-test-catalog-story="${wineCellar}"]`)
      .containsText('App of the week', 'the lead is the pick of the week');
    assert
      .dom(`[data-test-catalog-story="${artGallery}"]`)
      .containsText('New card', 'a listing that follows says what you get');
  });

  test('a story shows its example as art, or else the listing’s thumbnail', async function (assert) {
    await visitShelf();
    await waitFor(
      `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-example] [data-test-cellar]`,
    );

    assert
      .dom(
        `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-example="${cellar}"]`,
      )
      .containsText(
        'A cellar of forty bottles',
        'the example’s prerendered page is the art',
      );
    assert
      .dom(
        `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-thumbnail]`,
      )
      .doesNotExist('the art replaces the thumbnail');
    assert
      .dom(
        `[data-test-catalog-story="${recipeBox}"] [data-test-catalog-story-thumbnail]`,
      )
      .hasAttribute(
        'src',
        thumbnail,
        'a listing with no example shows its thumbnail',
      );
    assert
      .dom(
        `[data-test-catalog-story="${recipeBox}"] [data-test-catalog-story-example]`,
      )
      .doesNotExist();
  });

  test('Try it opens the example', async function (assert) {
    await visitShelf();
    assert
      .dom(
        `[data-test-catalog-story="${recipeBox}"] [data-test-catalog-story-try]`,
      )
      .doesNotExist('a listing with no example has nothing to try');

    await click(
      `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-try]`,
    );

    assert.dom('[data-test-dashboard]').doesNotExist();
    assert.deepEqual(openedStacks(), [[`${catalog.url}index`, cellar]]);
    assert.strictEqual(operatorModeState().state.submode, 'interact');
    await waitFor('[data-test-stack-card] [data-test-cellar]');
    assert
      .dom('[data-test-stack-card] [data-test-cellar]')
      .hasText('A cellar of forty bottles', 'the example renders in the stack');
  });

  test('Details opens the listing', async function (assert) {
    await visitShelf();

    await click(
      `[data-test-catalog-story="${wineCellar}"] [data-test-catalog-story-action]`,
    );

    assert.dom('[data-test-dashboard]').doesNotExist();
    assert.deepEqual(openedStacks(), [[`${catalog.url}index`, wineCellar]]);
    assert.strictEqual(operatorModeState().state.submode, 'interact');
  });

  test('the story’s headline opens the listing', async function (assert) {
    await visitShelf();

    await click(
      `[data-test-catalog-story="${recipeBox}"] [data-test-catalog-story-open]`,
    );

    assert.dom('[data-test-dashboard]').doesNotExist();
    assert.deepEqual(openedStacks(), [[`${catalog.url}index`, recipeBox]]);
  });

  test('See the full catalog opens the catalog', async function (assert) {
    await visitShelf();

    await click('[data-test-catalog-see-all]');

    assert.dom('[data-test-dashboard]').doesNotExist();
    assert.deepEqual(openedStacks(), [[`${catalog.url}index`]]);
  });
});

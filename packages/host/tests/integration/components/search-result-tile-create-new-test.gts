import { render, waitUntil } from '@ember/test-helpers';

import { module, test } from 'qunit';

import { baseCardRef, rri } from '@cardstack/runtime-common';

import SearchResultTile from '@cardstack/host/components/search/result-tile';
import type { NewCardArgs } from '@cardstack/host/utils/search/types';

import { setupRenderingTest } from '../../helpers/setup';

const noop = () => {};

const baseTypeNewCard: NewCardArgs = {
  ref: baseCardRef,
  relativeTo: undefined,
  realmURL: rri('http://test/'),
};

const cardsGridNewCard: NewCardArgs = {
  ref: { module: rri('@cardstack/base/cards-grid'), name: 'CardsGrid' },
  relativeTo: undefined,
  realmURL: rri('http://test/'),
};

const systemCardNewCard: NewCardArgs = {
  ref: { module: rri('@cardstack/base/system-card'), name: 'SystemCard' },
  relativeTo: undefined,
  realmURL: rri('http://test/'),
};

const unloadableTypeNewCard: NewCardArgs = {
  ref: { module: rri('http://test/missing.gts'), name: 'Missing' },
  relativeTo: undefined,
  realmURL: rri('http://test/'),
};

module('Integration | search/result-tile (create new)', function (hooks) {
  setupRenderingTest(hooks);

  test('the base card type reads "Create New" and names the type and workspace accessibly', async function (assert) {
    await render(
      <template>
        <SearchResultTile
          @newCard={{baseTypeNewCard}}
          @newCardRealmName='Experiments'
          @isSelected={{false}}
          @onSelect={{noop}}
        />
      </template>,
    );
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-item-button-create-new]')
          ?.getAttribute('aria-label') === 'Create new card in Experiments',
    );

    assert.dom('[data-test-item-button-create-new]').hasText('Create New');
    assert
      .dom('[data-test-item-button-create-new]')
      .hasAttribute('aria-label', 'Create new card in Experiments')
      .doesNotHaveAttribute('title');
    assert
      .dom('[data-test-item-button-create-new]')
      .doesNotIncludeText('CardDef');
    assert.notOk(
      document
        .querySelector('[data-test-item-button-create-new]')
        ?.outerHTML.includes('CardDef'),
      'no attribute carries the code name either',
    );
  });

  test('a type is named by its display name, not its export name', async function (assert) {
    await render(
      <template>
        <SearchResultTile
          @newCard={{cardsGridNewCard}}
          @newCardRealmName='Experiments'
          @isSelected={{false}}
          @onSelect={{noop}}
        />
      </template>,
    );

    assert.dom('[data-test-item-button-create-new]').hasText('Create New');
    assert
      .dom('[data-test-item-button-create-new]')
      .hasAttribute('aria-label', 'Create new Cards Grid card in Experiments');
  });

  test('a display name that already ends in "Card" is not followed by another "card"', async function (assert) {
    await render(
      <template>
        <SearchResultTile
          @newCard={{systemCardNewCard}}
          @newCardRealmName='Experiments'
          @isSelected={{false}}
          @onSelect={{noop}}
        />
      </template>,
    );

    assert
      .dom('[data-test-item-button-create-new]')
      .hasAttribute('aria-label', 'Create new System Card in Experiments');
  });

  test('a type that cannot be loaded falls back to "card", never its export name', async function (assert) {
    await render(
      <template>
        <SearchResultTile
          @newCard={{unloadableTypeNewCard}}
          @newCardRealmName='Experiments'
          @isSelected={{false}}
          @onSelect={{noop}}
        />
      </template>,
    );

    assert.dom('[data-test-item-button-create-new]').hasText('Create New');
    assert
      .dom('[data-test-item-button-create-new]')
      .hasAttribute('aria-label', 'Create new card in Experiments');
    assert.notOk(
      document
        .querySelector('[data-test-item-button-create-new]')
        ?.outerHTML.includes('Missing'),
      'the export name never appears',
    );
  });
});

import { module, test } from 'qunit';

import {
  cardsReindexed,
  indexCardReindexed,
} from '@cardstack/host/components/operator-mode/dashboard/workspace-pins';

const realmURL = 'http://test-realm/test/';

module('Unit | workspace pins', function () {
  test('a listed index event moves pins only when it names the index card', function (assert) {
    assert.true(
      indexCardReindexed(
        {
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [`${realmURL}index`],
          realmURL,
        },
        realmURL,
      ),
    );
    assert.false(
      indexCardReindexed(
        {
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [`${realmURL}Person/1`],
          realmURL,
        },
        realmURL,
      ),
    );
  });

  test("a listed index event moves a desk's pinned cards only when it names one of them", function (assert) {
    let pinned = [
      `${realmURL}notes.json`,
      'http://other-realm/test/roadmap.json',
    ];
    let event = (invalidations: string[]) => ({
      eventName: 'index' as const,
      indexType: 'incremental' as const,
      invalidations,
      realmURL,
    });
    assert.true(
      cardsReindexed(event([`${realmURL}notes`]), pinned),
      'a card is matched with or without its .json',
    );
    assert.true(
      cardsReindexed(event(['http://other-realm/test/roadmap.json']), pinned),
      'a card in another realm is matched by its URL',
    );
    assert.false(cardsReindexed(event([`${realmURL}Person/1`]), pinned));
  });

  test('a realm-wide index event may have moved the index card', function (assert) {
    assert.true(
      indexCardReindexed(
        {
          eventName: 'index',
          indexType: 'incremental',
          realmWide: true,
          realmURL,
        },
        realmURL,
      ),
      'a pass too large to list what it moved is treated as reindexing the index card',
    );
  });
});

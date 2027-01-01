import { module, test } from 'qunit';

import { cardMenuEntries } from '@cardstack/host/lib/card-menu-entries';

import type { MenuItemOptions } from '@cardstack/base/card-api';

const action = () => {};
const Icon = { name: 'icon' } as unknown as NonNullable<
  MenuItemOptions['icon']
>;
const Details = { name: 'details' } as unknown as NonNullable<
  MenuItemOptions['subtextComponent']
>;

module('Unit | card-menu-entries', function () {
  test("a card's own menu items keep their icons, second line and trailing text", function (assert) {
    let entries = cardMenuEntries([
      { label: 'Selected', action, header: true },
      {
        label: 'Export',
        action,
        icon: Icon,
        subtext: 'As a spreadsheet',
        postscript: '.CSV',
      },
      {
        label: 'Move',
        action,
        iconURL: '/test-fixtures/realm-images/4k-origami-flock.jpg',
        subtext: '',
        subtextComponent: Details,
      },
    ]);

    assert.propContains(entries, [
      {
        label: 'Export',
        icon: Icon,
        description: 'As a spreadsheet',
        meta: '.CSV',
      },
      {
        label: 'Move',
        iconURL: '/test-fixtures/realm-images/4k-origami-flock.jpg',
        description: Details,
      },
    ]);
    assert.strictEqual(entries.length, 2, 'a header item is left out');
  });
});

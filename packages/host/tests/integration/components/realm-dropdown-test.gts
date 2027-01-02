import { getOwner } from '@ember/owner';
import Service from '@ember/service';
import {
  click,
  fillIn,
  render,
  type RenderingTestContext,
} from '@ember/test-helpers';

import { tracked } from '@glimmer/tracking';

import { module, test } from 'qunit';

import RealmDropdown, {
  type RealmDropdownItem,
} from '@cardstack/host/components/realm-dropdown';

import { setupRenderingTest } from '../../helpers/setup';

const REALM_COUNT = 400;

function realmURL(index: number) {
  return `https://realms.example/user/realm-${index}/`;
}

function realmName(index: number) {
  return `Workspace ${String(index).padStart(3, '0')}`;
}

// Each read of a realm's `info` or `canWrite` scans every known realm in the
// real service, so the reads are what a long list costs. This counts them.
class CountingRealmService extends Service {
  reads = 0;

  allRealmsInfo = Object.fromEntries(
    Array.from({ length: REALM_COUNT }, (_, index) => {
      let count = () => this.reads++;
      return [
        realmURL(index),
        {
          get info() {
            count();
            return { name: realmName(index), iconURL: null };
          },
          get canWrite() {
            count();
            return true;
          },
        },
      ];
    }),
  );

  defaultWritableRealm = null;

  async ensureRealmMeta() {}
}

class Selection {
  @tracked url = realmURL(7);

  select = (item: RealmDropdownItem) => {
    this.url = item.path;
  };
}

module('Integration | components | realm dropdown', function (hooks) {
  setupRenderingTest(hooks);

  let realmService: CountingRealmService;
  let selection: Selection;

  hooks.beforeEach(async function (this: RenderingTestContext) {
    let owner = getOwner(this)!;
    owner.register('service:realm', CountingRealmService);
    realmService = owner.lookup(
      'service:realm',
    ) as unknown as CountingRealmService;
    selection = new Selection();
    let state = selection;

    await render(
      <template>
        <RealmDropdown
          @selectedRealmURL={{state.url}}
          @onSelect={{state.select}}
          @searchable={{true}}
        />
      </template>,
    );
  });

  test('opening a list of hundreds of realms reads each realm a fixed number of times', async function (assert) {
    await click('[data-test-realm-dropdown-trigger]');

    assert
      .dom('[data-test-boxel-menu-item]')
      .exists({ count: REALM_COUNT }, 'every realm is listed');
    assert
      .dom('[data-test-boxel-menu-item-selected]')
      .exists({ count: 1 }, 'one realm is marked as selected');
    assert
      .dom('[data-test-boxel-menu-item-selected]')
      .hasText(realmName(7), 'the selected realm is the one marked');

    // Reading the realms again for each row would take REALM_COUNT times as
    // many reads, so the exact allowance doesn't matter.
    let readsPerRealm = realmService.reads / REALM_COUNT;
    assert.true(
      readsPerRealm <= 10,
      `each realm is read at most 10 times (read ${readsPerRealm} times)`,
    );
  });

  test('searching a long list and picking a match selects it', async function (assert) {
    await click('[data-test-realm-dropdown-trigger]');
    realmService.reads = 0;
    await fillIn('[data-test-realm-dropdown-search]', 'workspace 39');

    assert
      .dom('[data-test-boxel-menu-item]')
      .exists({ count: 10 }, 'only the matching realms are listed');
    assert.strictEqual(realmService.reads, 0, 'filtering reads no realm again');

    await click(`[data-test-boxel-menu-item-text="${realmName(395)}"]`);
    assert
      .dom('[data-test-selected-realm]')
      .hasText(realmName(395), 'the picked realm is shown');

    await click('[data-test-realm-dropdown-trigger]');
    assert
      .dom('[data-test-boxel-menu-item-selected]')
      .exists({ count: 1 })
      .hasText(realmName(395), 'the picked realm is the one marked');
  });
});

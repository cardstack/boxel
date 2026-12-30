import { click, waitFor, waitUntil } from '@ember/test-helpers';

import { module, test } from 'qunit';

import type { Realm } from '@cardstack/runtime-common';

import {
  setupAcceptanceTestRealm,
  setupAuthEndpoints,
  setupLocalIndexing,
  setupOnSave,
  setupUserSubscription,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  testRealmURL,
  visitOperatorMode,
} from '../../helpers';
import { HistoryFixture } from '../../helpers/history-fixture';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupApplicationTest } from '../../helpers/setup';

const ALICE = '@testuser:localhost';
const MANGO = `${testRealmURL}Pet/mango`;

function petJSON(name: string) {
  return JSON.stringify(
    {
      data: {
        type: 'card',
        attributes: { name },
        meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
      },
    },
    null,
    2,
  );
}

const petSource = `
  import { CardDef, Component, field, contains } from '@cardstack/base/card-api';
  import StringField from '@cardstack/base/string';
  import { bxl, jq } from '@cardstack/bxl';
  export class Pet extends CardDef {
    static displayName = 'Pet';
    @field name = contains(StringField);
    @field cardTitle = contains(StringField, {
      computeVia: bxl(jq\`.name\`),
    });
    static isolated = class Isolated extends Component {
      <template>
        <h2 data-test-pet-name><@fields.name /></h2>
      </template>
    };
  }
`;

module(
  'Acceptance | interact submode | card history restore',
  function (hooks) {
    let realm: Realm;
    let history: HistoryFixture;

    setupApplicationTest(hooks);
    setupLocalIndexing(hooks);
    setupOnSave(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: ALICE,
      activeRealms: [testRealmURL],
    });

    hooks.beforeEach(async function () {
      setupUserSubscription();
      setupAuthEndpoints();
      history = new HistoryFixture({ displayNames: { [ALICE]: 'Test User' } });
      history.commit({
        author: ALICE,
        timestamp: '2026-12-01T10:00:00.000Z',
        message: 'Add Pet/mango.json',
        files: { 'Pet/mango.json': petJSON('Mango the First') },
        trailers: { 'Boxel-Channel': ['host'] },
      });
      history.commit({
        author: ALICE,
        timestamp: '2026-12-02T10:00:00.000Z',
        message: 'Update Pet/mango.json',
        files: { 'Pet/mango.json': petJSON('Mango') },
        trailers: { 'Boxel-Channel': ['host'] },
      });
      ({ realm } = await setupAcceptanceTestRealm({
        mockMatrixUtils,
        history,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'pet.gts': petSource,
          'Pet/mango.json': petJSON('Mango'),
        },
      }));
    });

    async function openFirstVersion() {
      await visitOperatorMode({
        stacks: [[{ id: MANGO, format: 'isolated' }]],
      });
      await waitFor(`[data-test-stack-card="${MANGO}"] [data-test-pet-name]`);
      await click(
        `[data-test-stack-card="${MANGO}"] [data-test-more-options-button]`,
      );
      await click('[data-test-boxel-menu-item-text="History"]');
      await waitFor('[data-test-revision-timeline]');
      await click(`[data-test-history-view="${history.idOf(0)}"]`);
      await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
      await click('[data-test-card-history-restore]');
      await waitFor('[data-test-restore-plan]');
    }

    test('restoring a version shows its plan, then the open card takes the old content', async function (assert) {
      await openFirstVersion();
      assert
        .dom('[data-test-restore-plan-change="Pet/mango.json"]')
        .containsText('Restore', 'the plan writes the card back');
      assert
        .dom('[data-test-restore-plan-change="Pet/mango.json"]')
        .containsText('Mango the First', 'the diff shows the old content');

      await click('[data-test-pretui-alertdialog-confirm]');
      await waitFor('[data-test-card-history-restored]');

      await waitUntil(
        () =>
          document
            .querySelector(
              `[data-test-stack-card="${MANGO}"] [data-test-pet-name]`,
            )
            ?.textContent?.trim() === 'Mango the First',
        {
          timeout: 5000,
          timeoutMessage:
            'the open card kept its state from before the restore',
        },
      );
      let file = await realm.realmIndexQueryEngine.instance(new URL(MANGO));
      assert.strictEqual(
        (file as any)?.instance?.attributes?.name,
        'Mango the First',
        'the realm holds the restored content',
      );
      assert.dom('[data-test-restore-dialog]').doesNotExist();
      assert
        .dom(`[data-test-history-view="${history.idOf(0)}"]`)
        .isFocused('focus returns to the restored version in the timeline');
    });

    test('a change after the preview refuses the restore, and the dialog plans again', async function (assert) {
      await openFirstVersion();
      await realm.write('Pet/mango.json', petJSON('Mango, edited elsewhere'));

      await click('[data-test-pretui-alertdialog-confirm]');
      await waitFor('[data-test-restore-conflict]');
      assert
        .dom('[data-test-restore-conflict]')
        .containsText('Changed since the preview');
      await waitFor('[data-test-restore-plan]');
      assert
        .dom('[data-test-restore-plan-change="Pet/mango.json"]')
        .containsText(
          'Mango, edited elsewhere',
          'the new plan runs from what is on disk now',
        );
      assert.dom('[data-test-card-history-restored]').doesNotExist();

      await click('[data-test-pretui-alertdialog-confirm]');
      await waitFor('[data-test-card-history-restored]');
      await waitUntil(
        () =>
          document
            .querySelector(
              `[data-test-stack-card="${MANGO}"] [data-test-pet-name]`,
            )
            ?.textContent?.trim() === 'Mango the First',
        { timeout: 5000 },
      );
      assert
        .dom(`[data-test-stack-card="${MANGO}"] [data-test-pet-name]`)
        .hasText('Mango the First', 'confirming the new plan restores');
    });
  },
);

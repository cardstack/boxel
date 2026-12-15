import { click, waitFor } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import type { MenuItemOptions } from '@cardstack/boxel-ui/helpers';

import { baseRealm, getMenuItems } from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import AnswerCard from '@cardstack/host/components/ai-assistant/answer-card';

import {
  testRealmURL,
  setupLocalIndexing,
  setupIntegrationTestRealm,
  setupOperatorModeStateCleanup,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

import type { CardDef } from '@cardstack/base/card-api';

module('Integration | ai-assistant card menu failure', function (hooks) {
  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
    autostart: true,
  });

  test('a failing action in an answer card menu shows a failure toast', async function (assert) {
    let loader: Loader = getService('loader-service').loader;
    let cardApi = await loader.import<
      typeof import('@cardstack/base/card-api')
    >('@cardstack/base/card-api');
    let { CardDef, field, contains } = cardApi;
    let { default: StringField } = await loader.import<
      typeof import('@cardstack/base/string')
    >('@cardstack/base/string');

    class FailingMenuCard extends CardDef {
      @field cardTitle = contains(StringField);
      [getMenuItems](): MenuItemOptions[] {
        return [
          {
            label: 'Explode',
            action: async () => {
              throw new Error('boom');
            },
          },
        ];
      }
    }

    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'failing-menu-card.gts': { FailingMenuCard },
        'FailingMenuCard/1.json': {
          data: {
            type: 'card',
            attributes: { cardTitle: 'Bad Card' },
            meta: {
              adoptsFrom: {
                module: '../failing-menu-card',
                name: 'FailingMenuCard',
              },
            },
          },
        },
      },
    });
    let card = (await getService('store').get(
      `${testRealmURL}FailingMenuCard/1`,
    )) as CardDef;

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><AnswerCard @card={{card}} @format='embedded' /></template>
      },
    );
    await click('[data-test-answer-card-options]');
    await waitFor('[data-test-pretui-menu-panel] [role="menuitem"]');
    await click('[data-test-pretui-menu-panel] [role="menuitem"]');

    let toasts = getService('action-failures').toasts.items;
    assert.strictEqual(toasts.length, 1, 'one failure toast is shown');
    assert.strictEqual(toasts[0].title, 'Explode failed for Bad Card');
  });
});

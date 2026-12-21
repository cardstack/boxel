import type { RenderingTestContext } from '@ember/test-helpers';
import { find, render } from '@ember/test-helpers';

import { module, test } from 'qunit';

import CardError from '@cardstack/host/components/operator-mode/card-error';
import type { CardErrorJSONAPI } from '@cardstack/host/services/store';

import { setupRenderingTest } from '../../helpers/setup';

const CARD_URL = 'https://example.com/realm/Person/just-written';

function cardError(
  overrides: Partial<CardErrorJSONAPI> = {},
): CardErrorJSONAPI {
  return {
    id: CARD_URL,
    status: 404,
    title: 'Not Found',
    message: `Could not find ${CARD_URL}`,
    realm: 'https://example.com/realm/',
    meta: {
      lastKnownGoodHtml: null,
      cardTitle: null,
      scopedCssUrls: [],
      stack: null,
    },
    ...overrides,
  };
}

async function renderError(error: CardErrorJSONAPI) {
  await render(<template><CardError @error={{error}} /></template>);
}

module('Integration | Component | card-error awaiting index', function (hooks) {
  setupRenderingTest(hooks);

  test('a 404 the realm marked as awaiting indexing renders as work in progress, not as a failure', async function (this: RenderingTestContext, assert) {
    await renderError(cardError({ awaitingIndex: true }));

    assert
      .dom(`[data-test-card-awaiting-index="${CARD_URL}"]`)
      .exists('the pending placeholder stands in for the card')
      .containsText('Preparing this card');
    assert.dom('[data-test-card-error]').doesNotExist('no error body is shown');
    assert
      .dom('[data-test-error-display]')
      .doesNotExist('no error detail is offered — nothing has failed');
  });

  test('the pending spinners are sized and aligned to the text beside them', async function (this: RenderingTestContext, assert) {
    await renderError(cardError({ awaitingIndex: true }));

    let box = (selector: string) => find(selector)!.getBoundingClientRect();
    let middle = (rect: DOMRect) => rect.top + rect.height / 2;

    let headerSpinner = box(
      '[data-test-boxel-card-header-title] [data-test-loading-indicator]',
    );
    // the title's own text, not its line box, which the spinner can stretch
    let headerTitle = box(
      '[data-test-boxel-card-header-title] span:not([data-test-loading-indicator])',
    );
    assert.ok(
      Math.abs(middle(headerSpinner) - middle(headerTitle)) <= 1.5,
      `the header spinner is centered on the title (spinner ${middle(headerSpinner)}, title ${middle(headerTitle)})`,
    );

    let bodySpinner = box(
      '[data-test-card-awaiting-index] [data-test-loading-indicator]',
    );
    let headline = box('[data-test-card-awaiting-index-headline]');
    assert.ok(
      bodySpinner.height <= headline.height * 1.4,
      `the body spinner is in proportion to the headline (spinner ${bodySpinner.height}, headline ${headline.height})`,
    );
  });

  test('a narrow header hides the pending spinner, as it hides its icons', async function (this: RenderingTestContext, assert) {
    let error = cardError({ awaitingIndex: true });
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div style='width: 18rem'>
          <CardError @error={{error}} />
        </div>
      </template>,
    );

    assert
      .dom('[data-test-boxel-card-header-title] [data-test-loading-indicator]')
      .isNotVisible();
    assert
      .dom('[data-test-card-awaiting-index] [data-test-loading-indicator]')
      .isVisible('the body spinner still shows the card is on its way');
  });

  test('a plain 404 still renders as a card error', async function (this: RenderingTestContext, assert) {
    await renderError(cardError());

    assert
      .dom(`[data-test-card-error="${CARD_URL}"]`)
      .exists('the error body is shown');
    assert
      .dom('[data-test-card-awaiting-index]')
      .doesNotExist('nothing suggests the card is on its way');
  });
});

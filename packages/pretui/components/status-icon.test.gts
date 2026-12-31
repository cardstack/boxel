// Pretui — StatusIcon unit tests.
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
import { module, test } from 'qunit';
import { render } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { StatusIcon } from './status-icon';

module('Pretui | components/status-icon', function (hooks) {
  setupCardTest(hooks);

  test('it is hidden without a label and a named image with one', async function (assert) {
    await render(
      <template>
        <StatusIcon @tone='success' data-bare />
        <StatusIcon @tone='error' @style='outline' @label='Failed' data-named />
        <StatusIcon @tone='pending' @style='filled' data-state />
      </template>,
    );
    assert.dom('[data-bare]').hasAttribute('aria-hidden', 'true');
    assert.dom('[data-bare]').doesNotHaveAttribute('role');
    assert.dom('[data-bare]').hasAttribute('data-style', 'filled');
    assert.dom('[data-named]').doesNotHaveAttribute('aria-hidden');
    assert.dom('[data-named]').hasAttribute('role', 'img');
    assert.dom('[data-named]').hasAttribute('aria-label', 'Failed');
    assert.dom('[data-named]').hasAttribute('data-tone', 'danger');
    assert.dom('[data-state]').hasAttribute('data-style', 'outline');
  });
});

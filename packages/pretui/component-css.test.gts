// Pretui — tests of the componentCss test helper. Prose has both kinds of
// `:deep()` that a browser drops without an error when they are unwrapped wrong.
import { module, test } from 'qunit';
import { render } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Prose } from './components/prose';
import { componentCss } from './test-support/component-css';

module('Pretui | test-support/component-css', function (hooks) {
  setupCardTest(hooks);

  test('componentCss keeps a rule whose :deep() is in a selector list or holds a pseudo-element', async function (assert) {
    let sheet = document.head.appendChild(document.createElement('style'));
    try {
      sheet.textContent = `${await componentCss('prose')}
        [data-test-context] { --muted-foreground: rgb(1, 2, 3); }
        [data-test-context] ul { font-size: 10px; }`;
      await render(
        <template>
          <div data-test-context><Prose><ul><li>Lot 7</li></ul></Prose></div>
        </template>,
      );
      let list = document.querySelector('[data-test-context] ul')!;
      assert.strictEqual(getComputedStyle(list).paddingInlineStart, '14px', 'the list in a selector list');
      assert.strictEqual(getComputedStyle(list.querySelector('li')!, '::marker').color, 'rgb(1, 2, 3)', 'the marker pseudo-element');
    } finally {
      sheet.remove();
    }
  });
});

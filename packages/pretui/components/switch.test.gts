// Pretui — Switch unit tests.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness.
import { module, test } from 'qunit';
import { render, settled } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Switch } from './switch';

function sw(): HTMLButtonElement {
  return document.querySelector(
    '[data-test-pretui-switch]',
  ) as HTMLButtonElement;
}

// A real Enter keydown on a button also clicks it; test helpers don't
// synthesize that, so the test reads whether the keydown was prevented.
async function pressEnter(repeat: boolean) {
  let event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    key: 'Enter',
    repeat,
  });
  sw().dispatchEvent(event);
  await settled();
  return event;
}

module('Pretui | components/switch', function (hooks) {
  setupCardTest(hooks);

  test("@label is the switch's text content", async function (assert) {
    await render(<template><Switch @label='Notifications' /></template>);
    assert.strictEqual(sw().getAttribute('role'), 'switch');
    assert.strictEqual(sw().getAttribute('aria-checked'), 'false');
    assert.strictEqual(
      sw().textContent?.trim(),
      'Notifications',
      'the name is the button text',
    );
    assert.ok(
      sw().querySelector('[data-test-pretui-switch-label]'),
      'the name sits in the visually hidden span',
    );
  });

  test("a caller's type, role, and state don't replace the switch's own", async function (assert) {
    await render(
      <template>
        <Switch
          type='submit'
          role='menuitemcheckbox'
          aria-checked='true'
          data-state='checked'
        />
      </template>,
    );
    assert.strictEqual(sw().getAttribute('type'), 'button');
    assert.strictEqual(sw().getAttribute('role'), 'switch');
    assert.strictEqual(sw().getAttribute('aria-checked'), 'false');
    assert.strictEqual(sw().dataset['state'], 'unchecked');
  });

  test('an auto-repeated Enter keydown is prevented', async function (assert) {
    await render(<template><Switch /></template>);
    let first = await pressEnter(false);
    assert.false(
      first.defaultPrevented,
      'a fresh Enter keeps the button activation',
    );
    let held = await pressEnter(true);
    assert.true(held.defaultPrevented, 'an auto-repeated Enter is suppressed');
  });

  test('@size resolves onto the house scale', async function (assert) {
    await render(<template><Switch @size='lg' /></template>);
    assert.strictEqual(sw().dataset['size'], 'l');
    assert.notOk(
      sw().querySelector('[data-test-pretui-switch-label]'),
      'no label span without @label',
    );
  });
});

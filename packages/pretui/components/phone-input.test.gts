// Pretui — PhoneInput unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness (the scoped-css attribute is stamped, the rules are
// not applied).
import { module, test } from 'qunit';
import { render, fillIn, blur } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { PhoneInput } from './phone-input';

function q(sel: string): HTMLElement {
  return document.querySelector(sel) as HTMLElement;
}
function field(wrapper: string): HTMLInputElement {
  return q(`${wrapper} input`) as HTMLInputElement;
}

module('Pretui | components/phone-input', function (hooks) {
  setupCardTest(hooks);

  test('PhoneInput reports a valid number as E.164, and formats it once the user leaves', async function (assert) {
    let values: string[] = [];
    const onInput = (v: string) => values.push(v);
    await render(<template><PhoneInput @controlId='phone' @onInput={{onInput}} /></template>);
    let input = field('[data-test-pretui-phone-input]');
    assert.strictEqual(input.id, 'phone');

    await fillIn(input, '2025550123');
    assert.strictEqual(values.at(-1), '+12025550123', 'the E.164 string reaches @onInput, not the typed text');
    assert.strictEqual(input.value, '2025550123', 'the entry is left alone while typing');

    await blur(input);
    assert.strictEqual(input.value, '+1 202-555-0123');
    assert.strictEqual(values.at(-1), '+12025550123');
  });

  test('PhoneInput shows a stored number formatted, and a stored non-number as it is', async function (assert) {
    await render(<template>
      <PhoneInput @value='+442079460958' data-test-number />
      <PhoneInput @value='ask Mei' data-test-text />
    </template>);
    let value = (sel: string) => (q(sel) as HTMLInputElement).value;
    assert.strictEqual(value('[data-test-number]'), '+44 20 7946 0958');
    assert.strictEqual(value('[data-test-text]'), 'ask Mei');
    assert.strictEqual(q('[data-test-text]').getAttribute('aria-invalid'), 'true');
  });

  test('PhoneInput says what is wrong with a number', async function (assert) {
    let errors: (string | null)[] = [];
    const onValidation = (e: string | null) => errors.push(e);
    await render(<template><PhoneInput @onValidation={{onValidation}} /></template>);
    let input = field('[data-test-pretui-phone-input]');
    let entries: [string, string | null][] = [
      ['202555', 'Phone number is too short. Check for missing digits'],
      ['202555012345', 'Phone number is too long. Check for extra digits'],
      ['+999123', 'Enter a valid country calling code'],
      [
        '5',
        'Enter a valid phone number. Numbers with a country code must start with "+"',
      ],
      ['', null],
    ];
    for (let [entry, error] of entries) {
      await fillIn(input, entry);
      await blur(input);
      assert.strictEqual(errors.at(-1), error, entry || 'empty');
    }
  });

  test('PhoneInput accepts the boolean arg aliases', async function (assert) {
    await render(<template><PhoneInput @isDisabled={{true}} /></template>);
    assert.true(field('[data-test-pretui-phone-input]').disabled);
  });
});

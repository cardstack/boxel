// Pretui — EmailInput unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness (the scoped-css attribute is stamped, the rules are
// not applied).
import { module, test } from 'qunit';
import { tracked } from '@glimmer/tracking';
import { render, fillIn, focus, blur, settled } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { EmailInput } from './email-input';

function q(sel: string): HTMLElement {
  return document.querySelector(sel) as HTMLElement;
}
function field(wrapper: string): HTMLInputElement {
  return q(`${wrapper} input`) as HTMLInputElement;
}

module('Pretui | components/email-input', function (hooks) {
  setupCardTest(hooks);

  test('EmailInput passes the caller id through for label wiring', async function (assert) {
    await render(<template><EmailInput @value='mei@wuyi.test' @controlId='email' @placeholder='you@example.com' /></template>);
    let input = field('[data-test-pretui-email-input]');
    assert.strictEqual(input.id, 'email');
    assert.strictEqual(input.value, 'mei@wuyi.test');
    assert.strictEqual(input.placeholder, 'you@example.com');
  });

  test('EmailInput reports the value and its validity separately', async function (assert) {
    let values: string[] = [];
    let errors: (string | null)[] = [];
    const onInput = (v: string) => values.push(v);
    const onValidation = (e: string | null) => errors.push(e);
    await render(<template><EmailInput @onInput={{onInput}} @onValidation={{onValidation}} /></template>);

    await fillIn(field('[data-test-pretui-email-input]'), 'mei@wuyi.test');
    await blur(field('[data-test-pretui-email-input]'));
    assert.deepEqual(values.at(-1), 'mei@wuyi.test', 'the value arrives on its own channel');
    assert.deepEqual(errors.at(-1), null, 'and a good address reports no error');
  });

  test('EmailInput reports the format error for a bad address', async function (assert) {
    let errors: (string | null)[] = [];
    const onValidation = (e: string | null) => errors.push(e);
    await render(<template><EmailInput @onValidation={{onValidation}} /></template>);
    await fillIn(field('[data-test-pretui-email-input]'), 'not-an-address');
    await blur(field('[data-test-pretui-email-input]'));
    assert.strictEqual(errors.at(-1), 'Email must include an "@" symbol', 'the message text, not a validation object');
  });

  test('EmailInput shows an error on blur, keeps it until the entry is fixed, and waits for blur again', async function (assert) {
    await render(<template><EmailInput @describedBy='hint' /></template>);
    let input = field('[data-test-pretui-email-input]');
    let error = () =>
      q('[data-test-pretui-text-control-error]')?.textContent?.trim();

    await fillIn(input, 'mei@wuyi');
    assert.strictEqual(error(), undefined, 'no error while typing');
    await blur(input);
    assert.strictEqual(
      error(),
      'Domain must include a period, like "example.com"',
    );
    assert.strictEqual(input.getAttribute('aria-invalid'), 'true');
    assert.strictEqual(
      input.getAttribute('aria-describedby'),
      `hint ${q('[data-test-pretui-text-control-error]').id}`,
      'the caller description, then the error',
    );

    await fillIn(input, 'mei@wuyi.');
    assert.strictEqual(
      error(),
      'The domain cannot start or end with "." or contain consecutive dots',
      'the error follows the entry',
    );
    await fillIn(input, 'mei@wuyi.test');
    assert.strictEqual(error(), undefined, 'and clears once it is valid');
    await fillIn(input, 'mei@');
    assert.strictEqual(error(), undefined, 'the next mistake waits for blur');
  });

  test('EmailInput requires an address only when @required', async function (assert) {
    await render(<template>
      <EmailInput data-test-optional />
      <EmailInput @required={{true}} data-test-required />
    </template>);
    await focus('[data-test-optional]');
    await blur('[data-test-optional]');
    assert.strictEqual(
      q('[data-test-optional]').getAttribute('aria-invalid'),
      null,
    );
    await focus('[data-test-required]');
    await blur('[data-test-required]');
    assert.strictEqual(
      q('[data-test-pretui-text-control-error]').textContent?.trim(),
      'Enter an email address',
    );
  });

  test('EmailInput keeps an entry its owner declines, and follows a value set from outside', async function (assert) {
    class Owner {
      @tracked email = 'mei@wuyi.test';
      entry = '';
      note = (v: string) => (this.entry = v);
      storeIfValid = (e: string | null) => {
        if (e === null) this.email = this.entry;
      };
    }
    let owner = new Owner();
    await render(<template>
      <EmailInput
        @value={{owner.email}}
        @onInput={{owner.note}}
        @onValidation={{owner.storeIfValid}}
      />
    </template>);
    let input = field('[data-test-pretui-email-input]');

    await fillIn(input, 'lin@');
    await blur(input);
    assert.strictEqual(owner.email, 'mei@wuyi.test');
    assert.strictEqual(input.value, 'lin@', 'the declined entry stays');

    await fillIn(input, 'lin@wuyi.test');
    assert.strictEqual(owner.email, 'lin@wuyi.test');

    owner.email = 'mei@wuyi.test';
    await settled();
    assert.strictEqual(input.value, 'mei@wuyi.test', 'a reset shows');
  });

  test('EmailInput accepts the boolean arg aliases', async function (assert) {
    await render(<template><EmailInput @isDisabled={{true}} @isRequired={{true}} /></template>);
    let input = field('[data-test-pretui-email-input]');
    assert.true(input.disabled);
    assert.true(input.required);
  });
});

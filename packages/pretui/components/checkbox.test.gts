// Pretui — Checkbox unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness.
import { module, test } from 'qunit';
import { render, click } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Checkbox } from './checkbox';
import { Field } from './field';

module('Pretui | components/checkbox', function (hooks) {
  setupCardTest(hooks);

  test('its block is the label, and a click on it ticks the box', async function (assert) {
    let seen: boolean[] = [];
    const record = (checked: boolean) => seen.push(checked);
    await render(
      <template>
        <Checkbox @onCheckedChange={{record}}>
          <strong data-test-text>Allow it</strong>
        </Checkbox>
      </template>,
    );
    assert.dom('[data-test-pretui-checkbox]').hasText('Allow it');
    await click('[data-test-text]');
    assert.deepEqual(seen, [true]);
    assert.dom('[data-test-pretui-checkbox] input').isChecked();
  });

  test('attributes, @required and @invalid reach the input', async function (assert) {
    await render(
      <template>
        <Checkbox
          @label='Accept the terms'
          @required={{true}}
          @invalid={{true}}
          name='terms'
          aria-describedby='terms-error'
          data-test-terms
        />
      </template>,
    );
    assert.dom('[data-test-terms]').hasTagName('input');
    assert
      .dom('[data-test-terms]')
      .hasAttribute('name', 'terms')
      .hasAttribute('aria-describedby', 'terms-error')
      .hasAttribute('aria-invalid', 'true')
      .isRequired();
    assert.dom('[data-test-pretui-checkbox]').doesNotHaveAttribute('name');
  });

  test('@indeterminate holds across a click until the owner clears it', async function (assert) {
    let seen: boolean[] = [];
    const record = (checked: boolean) => seen.push(checked);
    await render(
      <template>
        <Checkbox
          @label='Select all'
          @checked={{false}}
          @indeterminate={{true}}
          @onCheckedChange={{record}}
        />
      </template>,
    );
    let input = document.querySelector(
      '[data-test-pretui-checkbox] input',
    ) as HTMLInputElement;
    assert.true(input.indeterminate, 'starts mixed');
    await click(input);
    assert.deepEqual(seen, [true], 'reports the tick');
    assert.true(input.indeterminate, 'stays mixed while the owner holds it');
    assert.false(input.checked, 'and unticked while the owner declines');
  });

  test('a click clears the mixed state when the owner ticks the box', async function (assert) {
    class Owner {
      @tracked checked = false;
      @tracked indeterminate = true;
      selectAll = (checked: boolean) => {
        this.checked = checked;
        this.indeterminate = false;
      };
    }
    let owner = new Owner();
    await render(
      <template>
        <Checkbox
          @label='Select all'
          @checked={{owner.checked}}
          @indeterminate={{owner.indeterminate}}
          @onCheckedChange={{owner.selectAll}}
        />
      </template>,
    );
    let input = document.querySelector(
      '[data-test-pretui-checkbox] input',
    ) as HTMLInputElement;
    assert.true(input.indeterminate, 'starts mixed');
    await click(input);
    assert.false(input.indeterminate, 'no longer mixed');
    assert.true(input.checked, 'and ticked');
  });

  test('@controlId lets a Field label it', async function (assert) {
    await render(
      <template>
        <Field @label='Visitors' as |controlId|>
          <Checkbox @controlId={{controlId}} @label='Allow them' />
        </Field>
      </template>,
    );
    let input = document.querySelector('[data-test-pretui-checkbox] input') as HTMLInputElement;
    assert.deepEqual(
      Array.from(input.labels ?? []).map((l) => l.textContent?.trim()),
      ['Visitors', 'Allow them'],
      "named by the Field's label and its own",
    );
  });
});

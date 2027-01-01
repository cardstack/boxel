// Pretui — Field unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness.
import { module, test } from 'qunit';
import { render, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Field } from './field';
import type { FieldStatusIcon } from './field';
import { Input } from './input';
import { PasswordInput } from './password-input';

const Mark: TemplateOnlyComponent<{ Element: SVGSVGElement }> = <template>
  <svg data-test-mark ...attributes></svg>
</template>;

module('Pretui | components/field', function (hooks) {
  setupCardTest(hooks);

  test('is vertical by default, its label pointing at the control by id', async function (assert) {
    await render(
      <template>
        <Field @label='Name' as |controlId|>
          <input id={{controlId}} data-test-control />
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-field]').hasAttribute('data-orientation', 'vertical');
    let control = document.querySelector('[data-test-control]') as HTMLInputElement;
    assert.dom('label[data-test-pretui-field-label]').hasAttribute('for', control.id);
    assert.strictEqual(control.labels?.[0]?.textContent?.trim(), 'Name', 'the control is named by the label');
  });

  test('@required marks the field after its label, leaving the label text alone', async function (assert) {
    await render(
      <template>
        <Field @label='Name' @required={{true}} as |controlId|>
          <input id={{controlId}} required data-test-control />
        </Field>
        <Field @label='Nickname' as |controlId|>
          <input id={{controlId}} />
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-field-required]').exists({ count: 1 });
    assert.dom('[data-test-pretui-field-required]').hasAttribute('aria-hidden', 'true');
    let control = document.querySelector('[data-test-control]') as HTMLInputElement;
    assert.strictEqual(
      control.labels?.[0]?.textContent?.trim(),
      'Name',
      'the control is still named by the label alone',
    );
  });

  test('horizontal puts the label and its icon in a column of their own', async function (assert) {
    await render(
      <template>
        <Field @label='Name' @orientation='horizontal' @icon={{Mark}} as |controlId|>
          <input id={{controlId}} />
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-field]').hasAttribute('data-orientation', 'horizontal');
    assert.dom('[data-test-pretui-field-head] [data-test-mark]').hasAttribute('aria-hidden', 'true', 'the icon is decorative');
    assert.dom('[data-test-pretui-field-body] input').exists('the control is in the column beside the label');
  });

  test('a group is named by the label, which then points at no control', async function (assert) {
    await render(
      <template>
        <Field @label='Kind' @labelTag='span' as |_controlId _messageId labelId|>
          <div role='radiogroup' aria-labelledby={{labelId}} data-test-group></div>
        </Field>
      </template>,
    );
    assert.dom('label').doesNotExist('no label element points at nothing');
    let labelId = document.querySelector('[data-test-group]')!.getAttribute('aria-labelledby')!;
    assert.dom(`#${labelId}`).hasText('Kind');
  });

  test('yields no label id without a label, so nothing points at a missing id', async function (assert) {
    await render(
      <template>
        <Field as |_controlId _messageId labelId|>
          <span aria-labelledby={{labelId}} data-test-control></span>
        </Field>
      </template>,
    );
    assert.dom('[data-test-control]').doesNotHaveAttribute('aria-labelledby');
  });

  test('@reserveMessage={{false}} keeps no message line until there is a message', async function (assert) {
    await render(
      <template>
        <Field @label='Name' @reserveMessage={{false}} as |controlId|>
          <input id={{controlId}} />
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-field-message]').doesNotExist('no line kept with nothing to say');

    await render(
      <template>
        <Field @label='Name' @reserveMessage={{false}} @error='Required' as |controlId|>
          <input id={{controlId}} />
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-field-message]').includesText('Required', 'an error still shows');
  });

  test('a status icon sits by its text, and inside the control only without text', async function (assert) {
    class State {
      @tracked status?: string = 'Saved';
      @tracked error?: string;
      @tracked icon?: FieldStatusIcon;
    }
    let state = new State();
    let byMessage = '[data-test-pretui-cue-glyph]';
    let inside = '[data-test-pretui-text-control-icon]';
    await render(
      <template>
        <Field
          @label='Name'
          @hint='Letters only'
          @status={{state.status}}
          @statusTone='success'
          @statusIcon={{state.icon}}
          @statusIconStyle='outline'
          @error={{state.error}}
          as |controlId|
        >
          <Input @controlId={{controlId}} />
          <Input @controlId='another' />
        </Field>
      </template>,
    );
    assert.dom(byMessage).exists({ count: 1 });
    assert.dom(byMessage).hasAttribute('data-style', 'outline');
    assert.dom(inside).doesNotExist('the text has the icon');

    state.error = 'Name is taken';
    await settled();
    assert.dom(byMessage).doesNotExist('an error with text is text alone');
    assert.dom(inside).doesNotExist();

    state.error = undefined;
    state.status = undefined;
    await settled();
    assert.dom(byMessage).doesNotExist();
    assert.dom(inside).exists({ count: 1 }, 'only in the control the field labels');
    assert.dom(inside).hasAttribute('data-test-pretui-text-control-icon', 'success');
    assert.dom(inside).hasAttribute('data-style', 'outline');
    assert.dom(inside).hasAttribute('aria-label', 'Success');
    assert
      .dom('input[aria-describedby]')
      .hasAttribute('aria-describedby', document.querySelector(inside)!.id, 'the icon describes its control');

    state.icon = 'none';
    await settled();
    assert.dom(inside).doesNotExist();
    state.status = 'Saved';
    await settled();
    assert.dom(byMessage).doesNotExist();
    assert.dom('[data-test-pretui-field-status]').hasText('Saved');

    state.icon = 'field';
    await settled();
    assert.dom(byMessage).doesNotExist();
    assert.dom(inside).hasAttribute('data-test-pretui-text-control-icon', 'success');
    assert.dom(inside).hasAttribute('aria-hidden', 'true', 'the text says it');
    state.error = 'Name is taken';
    await settled();
    assert.dom(inside).hasAttribute('data-test-pretui-text-control-icon', 'danger');
  });

  test('an empty error or status counts as none', async function (assert) {
    await render(
      <template>
        <Field @error='' @status='Saved' @statusTone='success' @hint='Letters only' data-status as |controlId|>
          <input id={{controlId}} />
        </Field>
        <Field @error='' @status='' @hint='Letters only' data-hint as |controlId|>
          <input id={{controlId}} />
        </Field>
      </template>,
    );
    assert.dom('[data-status] [data-test-pretui-field-message]').hasText('Saved');
    assert.dom('[data-hint] [data-test-pretui-field-message]').hasText('Letters only');
  });

  test('an inside error icon keeps clear of a button, and leaves a disabled control', async function (assert) {
    await render(
      <template>
        <Field @statusTone='danger' data-enabled as |controlId|>
          <PasswordInput @controlId={{controlId}} />
        </Field>
        <Field @statusTone='danger' data-disabled as |controlId|>
          <PasswordInput @controlId={{controlId}} @disabled={{true}} />
        </Field>
        <fieldset disabled>
          <Field @statusTone='danger' data-disabled as |controlId|>
            <PasswordInput @controlId={{controlId}} />
          </Field>
        </fieldset>
        <Field @statusTone='danger' data-invalid-input as |controlId|>
          <Input @controlId={{controlId}} @invalid={{true}} />
        </Field>
        <Field @statusTone='success' data-disagrees as |controlId|>
          <Input @controlId={{controlId}} @invalid={{true}} />
        </Field>
      </template>,
    );
    assert.dom('[data-enabled] input').hasAttribute('data-has-end', 'button-and-icon');
    assert.dom('[data-enabled] [data-test-pretui-text-control-icon]').hasAttribute('aria-label', 'Error');
    assert.dom('[data-disabled] [data-test-pretui-text-control-icon]').doesNotExist();
    assert
      .dom('[data-invalid-input] [data-test-pretui-text-control-icon]')
      .hasAttribute('aria-hidden', 'true', 'aria-invalid says it');
    assert
      .dom('[data-disagrees] [data-test-pretui-text-control-icon="danger"]')
      .exists('an invalid entry never shows a success icon');
  });

  test('@statusIconStyle also styles the icon of an invalid input with no message', async function (assert) {
    await render(
      <template>
        <Field @label='Name' @statusIconStyle='outline' as |controlId|>
          <Input @controlId={{controlId}} @invalid={{true}} />
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-text-control-icon="danger"]').hasAttribute('data-style', 'outline');
  });

  test('horizontal with no label gives the control the whole row', async function (assert) {
    await render(
      <template>
        <Field @orientation='horizontal' as |controlId|>
          <span id={{controlId}}></span>
        </Field>
      </template>,
    );
    assert.dom('[data-test-pretui-field-head]').doesNotExist();
    assert
      .dom('[data-test-pretui-field] > [data-test-pretui-field-body]:first-child')
      .exists('the body is the first column’s, which its rule spans across the row');
  });
});

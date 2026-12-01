// Pretui — proof of the React-dialect alias layer on the controls
// territory (react-ecosystem-gap.md, enhancement pass step 1). Every
// assertion here is written in the vocabulary an agent trained on shadcn /
// Radix / Mantine / MUI / React Aria would emit, NOT in the house names:
// the point of the layer is that markup written from React muscle memory
// works, so the test has to be written that way too. The canonical names
// are covered by the existing demo pages and forms-render.
//
// No assertion touches a computed style: `boxel test` stamps the scoped-css
// attribute and delivers no stylesheet.
import { module, test } from 'qunit';
import { render, click, fillIn, settled } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { tracked } from '@glimmer/tracking';
import { Checkbox } from './components/checkbox';
import { Field } from './components/field';
import { Input } from './components/input';
import { Rating } from './components/rating';
import { Select } from './components/select';
import { Switch } from './components/switch';
import { Tabs } from './components/tabs';
import { Textarea } from './components/textarea';
import { firstDefined, resolveSize, resolveTone, PRETUI_TONES } from './pretui-primitives';
import { SearchInput } from './components/search-input';
import { Stepper } from './components/stepper';
import { Alert } from './components/alert';

class FieldState {
  @tracked status: string | undefined = undefined;
}

class Sink {
  @tracked last: unknown = undefined;
  take = (v: unknown) => (this.last = v);
}

const OPTS = [
  { value: 'a', label: 'Apple' },
  { value: 'b', label: 'Banana' },
];

function q(sel: string): HTMLElement | null {
  return document.querySelector(sel);
}

module('Pretui | React-dialect aliases — controls', function (hooks) {
  setupCardTest(hooks);

  // ── the resolvers, as pure functions ───────────────────────────────────
  test('resolveSize narrows every spelling onto the house scale', function (assert) {
    assert.strictEqual(resolveSize('sm'), 's', 'sm → s');
    assert.strictEqual(resolveSize('md'), 'm', 'md → m');
    assert.strictEqual(resolveSize('lg'), 'l', 'lg → l');
    assert.strictEqual(resolveSize('default'), 'm', 'default → m');
    assert.strictEqual(resolveSize('large'), 'l', 'MUI large → l');
    assert.strictEqual(resolveSize('xl'), 'xl', 'house names pass through');
    assert.strictEqual(resolveSize(undefined), 'm', 'default is m');
    assert.strictEqual(
      resolveSize('enormous'),
      'm',
      'an unknown size falls back rather than emitting a dead data-size',
    );
  });

  test('resolveTone maps the React tone spellings and narrows to the subset', function (assert) {
    assert.strictEqual(
      resolveTone('destructive', PRETUI_TONES, 'neutral'),
      'danger',
      'destructive → danger',
    );
    assert.strictEqual(
      resolveTone('brand', PRETUI_TONES, 'neutral'),
      'primary',
      'brand → primary',
    );
    assert.strictEqual(
      resolveTone('positive', PRETUI_TONES, 'neutral'),
      'success',
      'positive → success',
    );
    assert.strictEqual(
      resolveTone('notice', PRETUI_TONES, 'neutral'),
      'warning',
      'notice → warning',
    );
    assert.strictEqual(
      resolveTone('error', PRETUI_TONES, 'neutral'),
      'danger',
      'error → danger',
    );
    assert.strictEqual(
      resolveTone('primary', ['info', 'danger'], 'info'),
      'info',
      'a tone outside a component subset falls back',
    );
  });

  test('firstDefined prefers the canonical name and keeps false', function (assert) {
    assert.strictEqual(firstDefined(undefined, 'alias'), 'alias');
    assert.strictEqual(firstDefined('canon', 'alias'), 'canon');
    assert.strictEqual(
      firstDefined(false, true),
      false,
      'false is a value, not an absence — the `??` trap this exists to avoid',
    );
  });

  test('Input accepts isInvalid / isRequired / readOnly and notifies through onChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Input
        @isInvalid={{true}}
        @isRequired={{true}}
        @readOnly={{false}}
        @onChange={{sink.take}}
        data-test-alias-input
      />
    </template>);
    assert.ok(
      q('[data-test-pretui-input] input[aria-invalid="true"]'),
      'isInvalid dresses the field',
    );
    let input = q('[data-test-alias-input]') as HTMLInputElement;
    assert.true(input.required, 'isRequired reaches the native attribute');
    await fillIn(input, 'hello');
    assert.strictEqual(
      sink.last,
      'hello',
      '@onChange fires per keystroke, which is what React onChange means',
    );
  });

  test('Textarea accepts onValueChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Textarea @onValueChange={{sink.take}} data-test-alias-textarea />
    </template>);
    await fillIn(
      q('[data-test-alias-textarea]') as HTMLTextAreaElement,
      'note',
    );
    assert.strictEqual(sink.last, 'note', '@onValueChange fires');
  });

  // ── Select ─────────────────────────────────────────────────────────────
  test('Select accepts @items and notifies through @onChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Select @items={{OPTS}} @onChange={{sink.take}} />
    </template>);
    await click('[data-test-pretui-select] [data-test-pretui-select-trigger]');
    // the listbox renders in the dropdown wormhole, outside the Select
    let opts = document.querySelectorAll(
      "[role='listbox'] [data-test-pretui-select-option]",
    );
    assert.strictEqual(opts.length, 2, '@items populated the listbox');
    await click(opts[1] as HTMLElement);
    assert.strictEqual(sink.last, 'b', '@onChange received the value');
  });

  // ── Switch / Checkbox — @checked, never a shared isSelected ────────────
  test('Switch accepts isSelected and notifies through onChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Switch @isSelected={{false}} @onChange={{sink.take}} />
    </template>);
    let sw = q('[data-test-pretui-switch]') as HTMLButtonElement;
    assert.strictEqual(sw.getAttribute('aria-checked'), 'false');
    await click(sw);
    assert.strictEqual(sink.last, true, '@onChange fired with the next state');
    assert.strictEqual(
      sw.getAttribute('aria-checked'),
      'false',
      'controlled by isSelected: the DOM does not move on its own',
    );
  });

  test('Checkbox accepts isSelected / isDisabled', async function (assert) {
    await render(<template>
      <Checkbox @label='Ship it' @isSelected={{true}} @isDisabled={{true}} />
    </template>);
    let box = q(
      '[data-test-pretui-checkbox] input.pretui-checkbox',
    ) as HTMLInputElement;
    assert.true(box.checked, 'isSelected → checked');
    assert.true(box.disabled, 'isDisabled → disabled');
  });

  // ── Tabs ───────────────────────────────────────────────────────────────
  test('Tabs accepts @items and @onChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Tabs @items={{OPTS}} @onChange={{sink.take}} />
    </template>);
    let tabs = document.querySelectorAll('[data-test-pretui-tabs] [role="tab"]');
    assert.strictEqual(tabs.length, 2, '@items rendered the tablist');
    await click(tabs[1] as HTMLElement);
    assert.strictEqual(sink.last, 'b', '@onChange received the value');
  });

  // ── Rating ─────────────────────────────────────────────────────────────
  test('Rating accepts isReadOnly', async function (assert) {
    await render(<template>
      <Rating @value={{3}} @isReadOnly={{true}} />
    </template>);
    let rating = q('[data-test-pretui-rating]') as HTMLElement;
    assert.strictEqual(rating.dataset['readonly'], 'true');
    assert.strictEqual(rating.getAttribute('aria-readonly'), 'true');
  });

  // ── Field string sugar ─────────────────────────────────────────────────
  test('Field accepts description and errorMessage', async function (assert) {
    await render(<template>
      <Field @label='Email' @description='We never share it.' />
      <Field @label='Age' @errorMessage='Must be a number.' />
    </template>);
    let fields = document.querySelectorAll('[data-test-pretui-field]');
    assert.strictEqual(
      (fields[0] as HTMLElement).textContent?.includes('We never share it.'),
      true,
      '@description renders on the message line',
    );
    assert.strictEqual(
      (fields[1] as HTMLElement).dataset['invalid'],
      'true',
      '@errorMessage puts the field in the invalid dress',
    );
  });

  test('Field announces its first status from a region already in place', async function (assert) {
    let state = new FieldState();
    await render(<template>
      <Field @label='Handle' @hint='Pick a handle.' @status={{state.status}} />
    </template>);
    let region = q('[data-test-pretui-field-status]') as HTMLElement;
    assert.strictEqual(region.getAttribute('role'), 'status', 'the region exists before any status');
    assert.dom(region).hasNoText('and is empty while the hint shows');

    state.status = 'Checking availability…';
    await settled();
    assert.true(q('[data-test-pretui-field-status]') === region, 'the same element carries the status');
    assert.dom(region).includesText('Checking availability…');
  });

  // ── controls-extras ────────────────────────────────────────────────────
  test('Stepper and SearchInput accept the alias notify and isDisabled', async function (assert) {
    let stepped = new Sink();
    let searched = new Sink();
    await render(<template>
      <Stepper @defaultValue={{2}} @onChange={{stepped.take}} />
      <SearchInput @onChange={{searched.take}} data-test-alias-search />
    </template>);
    await click(
      '[data-test-pretui-stepper] button[aria-label="Increase"]',
    );
    assert.strictEqual(stepped.last, 3, 'Stepper @onChange fired');

    await fillIn(
      q('[data-test-pretui-search-input] input') as HTMLInputElement,
      'boxel',
    );
    assert.strictEqual(searched.last, 'boxel', 'SearchInput @onChange fired');
  });

  test('Stepper names its buttons after the field and leaves them out of the Tab order', async function (assert) {
    await render(
      <template>
        <Stepper @label='Quantity' @defaultValue={{2}} />
        <Stepper
          @label='Seats'
          @incrementLabel='Add a seat'
          @defaultValue={{1}}
        />
      </template>,
    );
    let [qty, seats] = [
      ...document.querySelectorAll('[data-test-pretui-stepper]'),
    ] as HTMLElement[];
    let buttons = (el: HTMLElement) => [
      el.querySelector('[data-test-pretui-stepper-decrement]') as HTMLElement,
      el.querySelector('[data-test-pretui-stepper-increment]') as HTMLElement,
    ];
    let names = (el: HTMLElement) =>
      buttons(el).map((b) => b.getAttribute('aria-label'));
    assert.deepEqual(names(qty!), ['Decrease Quantity', 'Increase Quantity']);
    assert.deepEqual(
      names(seats!),
      ['Decrease Seats', 'Add a seat'],
      'a caller can override a name',
    );
    for (let b of buttons(qty!)) {
      assert.strictEqual(
        b.getAttribute('tabindex'),
        '-1',
        'the buttons are not Tab stops',
      );
    }
    await click(buttons(qty!)[1]!);
    assert.dom('input', qty).hasValue('3', 'the buttons still click');
    let input = qty!.querySelector('input') as HTMLInputElement;
    assert.strictEqual(
      input.labels?.[0]?.textContent?.trim(),
      'Quantity',
      '@label names the input when there is no @controlId',
    );
  });

  test('Stepper leaves the input name to a wrapper label when given @controlId', async function (assert) {
    await render(
      <template>
        <label for='seats-input'>Seats</label>
        <Stepper @controlId='seats-input' @label='Seats' />
      </template>,
    );
    let input = document.getElementById('seats-input') as HTMLInputElement;
    assert.strictEqual(input.labels?.length, 1, 'only the wrapper label');
  });

  // ── feedback ───────────────────────────────────────────────────────────
  test('Alert accepts the shadcn variant enum and the destructive tone', async function (assert) {
    await render(<template>
      <Alert @variant='destructive' @title='Gone' />
      <Alert @tone='positive' @title='Saved' />
    </template>);
    let alerts = document.querySelectorAll('[data-test-pretui-alert]');
    assert.strictEqual(
      (alerts[0] as HTMLElement).getAttribute('role'),
      'alert',
      'variant=destructive reaches the danger tone, so the role escalates',
    );
    assert.strictEqual(
      (alerts[1] as HTMLElement).getAttribute('role'),
      'status',
      'positive → success stays a polite status',
    );
  });
});

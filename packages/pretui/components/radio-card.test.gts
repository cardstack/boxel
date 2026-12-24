// Pretui — RadioCard unit tests. The card is a <label> around a real radio,
// so what is asserted is the platform contract that makes it work: one
// radiogroup, one shared name, the checked input following the value, and
// the callbacks. No assertion touches a computed style: the component's own
// `<style scoped>` is inert in this harness.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
import { module, test } from 'qunit';
import { render, click, settled } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { tracked } from '@glimmer/tracking';
import { RadioCard } from './radio-card';
import { RadioGroup } from './radio-group';
import type { ChoiceCardOption } from '../internal/choice-cards';

const PLANS: ChoiceCardOption[] = [
  { value: 'starter', title: 'Starter', description: 'One workspace', meta: '$0' },
  { value: 'team', title: 'Team', description: 'Shared workspaces', meta: '$24' },
  { value: 'legacy', title: 'Legacy', disabled: true },
];

const SEATS = [
  { value: 'five', label: 'Five seats' },
  { value: 'ten', label: 'Ten seats' },
];
const isTeam = (plan: ChoiceCardOption) => plan.value === 'team';

class Sink {
  @tracked last: string | undefined;
  calls = 0;
  take = (value: string) => {
    this.last = value;
    this.calls++;
  };
}

class Holder {
  @tracked value = 'starter';
}

function q(sel: string): HTMLElement {
  return document.querySelector(sel) as HTMLElement;
}
function all(sel: string): HTMLElement[] {
  return Array.from(document.querySelectorAll(sel)) as HTMLElement[];
}
function cards(): HTMLElement[] {
  return all('[data-test-pretui-radio-card] label.pretui-optioncard');
}
function radios(): HTMLInputElement[] {
  return all('[data-test-pretui-radio-card] input[type="radio"]') as HTMLInputElement[];
}

module('Pretui | components/radio-card', function (hooks) {
  setupCardTest(hooks);

  test('RadioCard is a radiogroup of labels, each wrapping one real radio with a shared name', async function (assert) {
    await render(<template>
      <RadioCard @label='Plan' @options={{PLANS}} @defaultValue='team' class='from-caller' />
    </template>);
    let root = q('[data-test-pretui-radio-card]');
    assert.strictEqual(root.getAttribute('role'), 'radiogroup', 'a real radiogroup');
    assert.strictEqual(root.getAttribute('aria-label'), 'Plan', '@label names the group');
    assert.true(root.classList.contains('from-caller'), '...attributes reach the root');
    assert.strictEqual(cards().length, 3, 'one card per option');
    cards().forEach((card) => {
      assert.strictEqual(card.tagName, 'LABEL', 'the card is the label');
      assert.strictEqual(card.querySelectorAll('input[type="radio"]').length, 1, 'one radio inside');
    });
    let names = new Set(radios().map((r) => r.name));
    assert.strictEqual(names.size, 1, 'the radios share one name, so arrow keys move between them');
    assert.ok([...names][0], 'the shared name is non-empty');
    assert.deepEqual(
      radios().map((r) => r.value),
      ['starter', 'team', 'legacy'],
      'each radio carries its option value',
    );
    assert.strictEqual(
      q('.pretui-optioncard-title').textContent?.trim(),
      'Starter',
      'the generated body shows the title',
    );
    assert.strictEqual(
      q('.pretui-optioncard-desc').textContent?.trim(),
      'One workspace',
      'and the description',
    );
    assert.strictEqual(q('.pretui-optioncard-meta').textContent?.trim(), '$0', 'and the meta figure');
  });

  test('RadioCard uncontrolled: clicking a card checks it, stamps data-selected and reports the value', async function (assert) {
    let sink = new Sink();
    let alias = new Sink();
    await render(<template>
      <RadioCard @options={{PLANS}} @defaultValue='starter' @onValueChange={{sink.take}} @onChange={{alias.take}} />
    </template>);
    assert.deepEqual(
      cards().map((c) => c.dataset['selected']),
      ['true', 'false', 'false'],
      'defaultValue selects the first card',
    );
    assert.true(radios()[0].checked, 'and checks its radio');
    await click(cards()[1]);
    assert.true(radios()[1].checked, 'the second radio is now checked');
    assert.false(radios()[0].checked, 'and the first is not');
    assert.deepEqual(
      cards().map((c) => c.dataset['selected']),
      ['false', 'true', 'false'],
      'data-selected followed the click',
    );
    assert.strictEqual(sink.last, 'team', 'onValueChange received the value');
    assert.strictEqual(alias.last, 'team', 'onChange alias received it too');
  });

  test('RadioCard controlled: the value does not move on its own, the parent moves it', async function (assert) {
    let holder = new Holder();
    let sink = new Sink();
    await render(<template>
      <RadioCard @options={{PLANS}} @value={{holder.value}} @onValueChange={{sink.take}} />
    </template>);
    await click(cards()[1]);
    assert.strictEqual(sink.last, 'team', 'the request is reported');
    assert.strictEqual(
      cards()[1].dataset['selected'],
      'false',
      'but the card does not select itself while @value is set',
    );
    assert.strictEqual(cards()[0].dataset['selected'], 'true', 'the controlled value still wins');
    assert.false(radios()[1].checked, 'the clicked radio is put back, so it matches its card');
    assert.true(radios()[0].checked, 'and the controlled one stays checked');
    await click(cards()[1]);
    assert.strictEqual(sink.calls, 2, 'the card can be requested again');
    holder.value = 'team';
    await render(<template>
      <RadioCard @options={{PLANS}} @value={{holder.value}} @onValueChange={{sink.take}} />
    </template>);
    assert.strictEqual(cards()[1].dataset['selected'], 'true', 'the parent moving @value selects the card');
    assert.true(radios()[1].checked, 'and checks its radio');
  });

  test('RadioCard @name is the form field every radio submits under', async function (assert) {
    await render(<template>
      <form data-test-form><RadioCard @name='plan' @options={{PLANS}} @defaultValue='team' /></form>
    </template>);
    assert.deepEqual(radios().map((r) => r.name), ['plan', 'plan', 'plan']);
    let data = new FormData(q('[data-test-form]') as HTMLFormElement);
    assert.strictEqual(data.get('plan'), 'team', 'a form submits the chosen value');
  });

  test('RadioCard disables a single option through option.disabled and the whole group through @disabled', async function (assert) {
    await render(<template><RadioCard @options={{PLANS}} /></template>);
    assert.true(radios()[2].disabled, 'the disabled option has a disabled radio');
    assert.strictEqual(cards()[2].dataset['disabled'], 'true', 'and the card is stamped');
    assert.false(radios()[0].disabled, 'the others are live');
    assert.strictEqual(cards()[0].dataset['disabled'], 'false');

    await render(<template><RadioCard @options={{PLANS}} @disabled={{true}} /></template>);
    assert.true(radios().every((r) => r.disabled), '@disabled disables every radio');
    assert.true(cards().every((c) => c.dataset['disabled'] === 'true'), 'and stamps every card');

    await render(<template><RadioCard @options={{PLANS}} @isDisabled={{true}} /></template>);
    assert.true(radios().every((r) => r.disabled), 'isDisabled is accepted as the alias');
  });

  test('RadioCard: a disabled option the owner selects is checked and aria-disabled until the selection moves', async function (assert) {
    let seen = new Sink();
    let asked = new Sink();
    await render(<template>
      <RadioCard @options={{PLANS}} @defaultValue='legacy' @onValueChange={{seen.take}} />
      <RadioCard @options={{PLANS}} @value='legacy' @onValueChange={{asked.take}} />
    </template>);
    let [own, controlled] = all('[data-test-pretui-radio-card]').map((group) =>
      Array.from(group.querySelectorAll('input')),
    );
    const state = (inputs: HTMLInputElement[]) =>
      inputs.map((i) => [i.checked, i.disabled, i.getAttribute('aria-disabled')]);
    const legacySelected = [
      [false, false, null],
      [false, false, null],
      [true, false, 'true'],
    ];
    assert.deepEqual(state(own!), legacySelected, 'checked and still focusable, so a screen reader hears the selection and Tab reaches the group');
    assert.deepEqual(state(controlled!), legacySelected);
    assert.strictEqual(cards()[2]!.dataset['disabled'], 'false', 'the card is not stamped data-disabled, so it is not dimmed as a whole');

    await click(cards()[2]!);
    assert.strictEqual(seen.calls, 0, 'activating the unavailable selection reports nothing');
    assert.deepEqual(state(own!), legacySelected, 'and changes nothing');

    await click(cards()[1]!);
    assert.strictEqual(seen.last, 'team', 'the reader can still pick an enabled option');
    assert.deepEqual(
      state(own!),
      [
        [false, false, null],
        [true, false, null],
        [false, true, null],
      ],
      'once the selection moves on, it is natively disabled like any other',
    );

    await click(cards()[4]!);
    await click(cards()[5]!);
    assert.strictEqual(asked.calls, 1, 'an owner that keeps its value is never asked for the disabled option');
    assert.strictEqual(asked.last, 'team');

    await render(<template><RadioCard @options={{PLANS}} @value='legacy' @disabled={{true}} /></template>);
    assert.deepEqual(
      radios().map((r) => [r.disabled, r.getAttribute('aria-disabled')]),
      [
        [true, null],
        [true, null],
        [true, null],
      ],
      '@disabled disables every radio natively, the selection included',
    );
  });

  test('RadioCard: clicking the disabled selection after a form reset reports nothing', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <form data-test-form>
        <RadioCard @options={{PLANS}} @value='legacy' @onValueChange={{sink.take}} />
      </form>
    </template>);
    // a reset unchecks every radio, so the next click fires `change`
    (q('[data-test-form]') as HTMLFormElement).reset();
    assert.false(radios()[2]!.checked, 'the reset unchecked the selection');
    await click(cards()[2]!);
    assert.true(radios()[2]!.checked, 'the click checks it again');
    assert.strictEqual(sink.calls, 0, 'the disabled option is never reported');
  });

  test('RadioCard lands @orientation and @columns as data attributes and defaults to vertical', async function (assert) {
    await render(<template><RadioCard @options={{PLANS}} /></template>);
    assert.strictEqual(q('[data-test-pretui-radio-card]').dataset['orientation'], 'vertical');
    assert.notOk(q('[data-test-pretui-radio-card]').dataset['columns'], 'no columns unless asked');

    await render(<template>
      <RadioCard @options={{PLANS}} @orientation='horizontal' @columns={{3}} />
    </template>);
    let root = q('[data-test-pretui-radio-card]');
    assert.strictEqual(root.dataset['orientation'], 'horizontal');
    assert.strictEqual(root.dataset['columns'], '3');
  });

  test('RadioCard accepts @items as the alias of @options', async function (assert) {
    await render(<template><RadioCard @items={{PLANS}} /></template>);
    assert.strictEqual(cards().length, 3, '@items rendered the cards');
  });

  test('RadioCard yields the option and its selected state to a default block, and renders a media block', async function (assert) {
    await render(<template>
      <RadioCard @options={{PLANS}} @defaultValue='team'>
        <:media as |option|><span data-test-media>{{option.value}}</span></:media>
        <:default as |option selected|>
          <span data-test-custom data-on={{if selected 'yes' 'no'}}>{{option.title}}!</span>
        </:default>
      </RadioCard>
    </template>);
    assert.strictEqual(all('.pretui-optioncard-title').length, 0, 'the generated title is replaced');
    assert.deepEqual(
      all('[data-test-custom]').map((el) => el.textContent?.trim()),
      ['Starter!', 'Team!', 'Legacy!'],
      'the block receives each option',
    );
    assert.deepEqual(
      all('[data-test-custom]').map((el) => el.dataset['on']),
      ['no', 'yes', 'no'],
      'and whether it is selected',
    );
    assert.deepEqual(
      all('[data-test-media]').map((el) => el.textContent?.trim()),
      ['starter', 'team', 'legacy'],
      'the media block renders once per card with the option',
    );
    assert.strictEqual(all('.pretui-optioncard-media').length, 3, 'inside the media slot');
  });

  test('RadioCard without a media block renders no media slot', async function (assert) {
    await render(<template><RadioCard @options={{PLANS}} /></template>);
    assert.strictEqual(all('.pretui-optioncard-media').length, 0);
  });

  test('RadioCard @variant list stamps the group and every row, and keeps the radio contract', async function (assert) {
    await render(<template><RadioCard @options={{PLANS}} @variant='list' @defaultValue='team' /></template>);
    assert.strictEqual(q('[data-test-pretui-radio-card]').getAttribute('data-variant'), 'list', 'on the root');
    assert.true(cards().every((c) => c.getAttribute('data-variant') === 'list'), 'on every row');
    assert.strictEqual(new Set(radios().map((r) => r.name)).size, 1, 'still one radio group');
    assert.strictEqual(q('.pretui-optioncard-meta').textContent?.trim(), '$0', 'meta is the trailing figure');
    await click(cards()[0]!);
    assert.true(radios()[0]!.checked, 'a click on a row checks its radio');
  });

  test('RadioCard: focus stays on its option when @options is replaced', async function (assert) {
    class State {
      @tracked options = PLANS;
    }
    let state = new State();
    await render(<template><RadioCard @options={{state.options}} @value='team' /></template>);
    let focused = radios()[1]!;
    focused.focus();

    state.options = state.options.map((option) => ({ ...option }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'equal options in new objects');

    state.options = [{ ...state.options[2]! }, { ...state.options[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the options around it reordered and removed');
    assert.deepEqual(radios().map((input) => [input.value, input.checked]), [[state.options[0]!.value, false], [state.options[1]!.value, true]]);

    state.options = [...state.options, { ...state.options[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'a second option with the same value');
    assert.strictEqual(radios().length, 3, 'which still draws its own row');

    state.options = state.options.slice(0, 2).map((option) => ({ ...option, disabled: true }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the selection becoming disabled');
  });

  test('RadioCard: a declined pick is undone when the caller overrides the role', async function (assert) {
    await render(<template><RadioCard @options={{PLANS}} @value='starter' role='group' /></template>);
    await click(radios()[1]!);
    assert.deepEqual(radios().map((radio) => radio.checked), [true, false, false]);
  });


  test('RadioCard: a pick leaves a radio group inside a card alone', async function (assert) {
    await render(
      <template>
        <RadioCard @options={{PLANS}} @value='starter' as |plan|>
          {{#if (isTeam plan)}}
            <RadioGroup @options={{SEATS}} @defaultValue='ten' />
          {{/if}}
        </RadioCard>
      </template>,
    );
    let inner = document.querySelector('input[value="ten"]') as HTMLInputElement;
    assert.true(inner.checked);
    await click('input[value="team"]');
    assert.dom('input[value="starter"]').isChecked('the declined pick is undone');
    assert.true(inner.checked, 'the inner group keeps its pick');
  });
});

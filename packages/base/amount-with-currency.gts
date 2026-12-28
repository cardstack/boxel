import NumberField from './number';
import { FieldDef, field, contains, Component } from './card-api';
import CurrencyField from './currency';
import { action } from '@ember/object';
import { on } from '@ember/modifier';
import { tracked } from '@glimmer/tracking';
import { startCase } from 'lodash-es';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { NumberInput } from '@cardstack/pretui/components/number-input';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import { ignoredByPasswordManagers } from './components/password-managers';

// The range NumberField accepts: beyond it a double no longer holds every
// whole number, so an amount there would not keep the value that was typed.
const MIN_AMOUNT = Number.MIN_SAFE_INTEGER;
const MAX_AMOUNT = Number.MAX_SAFE_INTEGER;
const formatBound = (n: number) => new Intl.NumberFormat().format(n);
const RANGE_MESSAGE = `Enter a number between ${formatBound(MIN_AMOUNT)} and ${formatBound(MAX_AMOUNT)}.`;
const INVALID_MESSAGE = 'Enter a valid number.';

class View extends Component<typeof AmountWithCurrency> {
  get formatNumberWithSeparator() {
    let num = this.args.model.amount;
    const currencySymbol = this.args.model.currency?.symbol;

    if (num === null || num === undefined) {
      num = 0;
    }

    return `${currencySymbol} ${num.toLocaleString('en-US')}`;
  }

  <template>{{this.formatNumberWithSeparator}}</template>
}

class Edit extends Component<typeof AmountWithCurrency> {
  declare args: Component<typeof AmountWithCurrency>['args'] & {
    cardOrField: typeof AmountWithCurrency;
  };

  @tracked private error: string | undefined;
  // A number input reports text it can't parse, such as `1e` or `-`, as an
  // empty value, the same as a cleared one. Only its validity tells them
  // apart, so it is read as the input event passes on its way to the input.
  private badInput = false;

  // The card shows its field's label in a container that isn't a <label>, so
  // the input gets a hidden label of its own in the same words.
  get inputLabel() {
    return this.args.fieldName ? startCase(this.args.fieldName) : 'Amount';
  }

  @action
  noteValidity(event: Event) {
    let input = event.target as HTMLInputElement;
    this.badInput = input.validity?.badInput ?? false;
  }

  // An entry that isn't a number in range is reported and not stored, so the
  // stored amount keeps its last good value while the entry stays in the box.
  @action
  setAmount(val: number | null) {
    if (val == null && this.badInput) {
      this.error = INVALID_MESSAGE;
    } else if (
      val != null &&
      !(Number.isFinite(val) && val >= MIN_AMOUNT && val <= MAX_AMOUNT)
    ) {
      this.error = RANGE_MESSAGE;
    } else {
      this.error = undefined;
    }
    if (this.error) {
      return;
    }
    // Edited in place so the value keeps its currency, its class and any
    // fields a subclass adds. It is still set, because the card doesn't hear
    // changes inside a value assigned after it was opened, and may hold none.
    // The new one is of the class the field declares, which may be a subclass.
    let model = this.args.model ?? new this.args.cardOrField();
    model.amount = val as number; // null clears it, as in NumberField
    if (model.currency && !model.currency.code) {
      model.currency.code = 'USD';
    }
    this.args.set(model);
  }

  <template>
    <Field
      @reserveMessage={{false}}
      class='input-selectable-currency-amount'
      {{on 'input' this.noteValidity capture=true}}
    >
      <:default as |controlId|>
        {{! One row of its own rather than Field's cue slots: the input's error
            line makes it taller, and the symbol and picker stay level with the
            box instead of centering on box and message together. }}
        <VisuallyHidden>
          <label for={{controlId}}>{{this.inputLabel}}</label>
        </VisuallyHidden>
        <div class='amount-row'>
          <span class='currency-symbol'>{{@model.currency.symbol}}</span>
          <div class='amount-input'>
            <NumberInput
              @controlId={{controlId}}
              @value={{@model.amount}}
              @placeholder='0.00'
              @invalid={{if this.error true false}}
              @errorMessage={{this.error}}
              @disabled={{not @canEdit}}
              @onInput={{this.setAmount}}
              {{ignoredByPasswordManagers}}
            />
          </div>
          <div class='input-selectable-currency'>
            <@fields.currency />
          </div>
        </div>
      </:default>
    </Field>
    <style scoped>
      .input-selectable-currency-amount {
        width: 100%;
        /* the app's full control size, as the currency picker has */
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      .amount-row {
        justify-self: stretch;
        display: flex;
        align-items: flex-start;
        gap: var(--boxel-sp-xs);
        min-width: 0;
      }
      /* level with the input box, whatever the error line below it adds */
      .currency-symbol {
        display: flex;
        align-items: center;
        min-height: var(--boxel-form-control-height);
      }
      .amount-input {
        flex: 1;
        min-width: 0;
      }
      .input-selectable-currency {
        min-width: 6.25rem;
      }
    </style>
  </template>
}

export default class AmountWithCurrency extends FieldDef {
  static displayName = 'Amount With Currency';

  @field amount = contains(NumberField);
  @field currency = contains(CurrencyField);

  static edit = Edit;
  static atom = View;
  static embedded = View;
}

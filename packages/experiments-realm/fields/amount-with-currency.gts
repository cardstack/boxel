import NumberField, {
  deserializeForUI,
  serializeForUI,
} from '@cardstack/base/number';
import { NumberSerializer } from '@cardstack/runtime-common';
import { TextInputValidator } from '@cardstack/base/text-input-validator';
import { FieldDef, field, contains } from '@cardstack/base/card-api';
import { Component } from '@cardstack/base/card-api';
import { CurrencyField } from './currency';
import { action } from '@ember/object';
import { Input } from '@cardstack/pretui/components/input';

class View extends Component<typeof AmountWithCurrency> {
  get formatNumberWithSeparator() {
    let num = this.args.model.amount;
    const currencySymbol = this.args.model.currency?.symbol;

    if (num === null || num === undefined) {
      num = 0;
    }

    return `${currencySymbol} ${num.toLocaleString('en-US')}`;
  }

  <template>
    {{this.formatNumberWithSeparator}}
  </template>
}

class Edit extends Component<typeof AmountWithCurrency> {
  @action
  setAmount(val: number | null | undefined) {
    let newModel = new AmountWithCurrency();
    if (val != null) {
      newModel.amount = val;
    }
    newModel.currency.code = newModel.currency.code || 'USD';
    this.args.set(newModel);
  }

  textInputValidator: TextInputValidator<number> = new TextInputValidator(
    () => this.args.model.amount ?? null,
    (val) => this.setAmount(val),
    deserializeForUI,
    serializeForUI,
    NumberSerializer.validate,
  );

  @action
  setCurrency(val: CurrencyField) {
    let newModel = new AmountWithCurrency();
    newModel.amount = this.args.model.amount as number;
    newModel.currency = val;
    this.args.set(newModel);
  }

  <template>
    <div class='amount-row'>
      <div class='amount-input'>
        <Input
          @prefix={{@model.currency.symbol}}
          @value={{this.textInputValidator.asString}}
          @placeholder='0.00'
          @invalid={{this.textInputValidator.isInvalid}}
          @errorMessage={{this.textInputValidator.errorMessage}}
          @announceErrors={{true}}
          @onInput={{this.textInputValidator.onInput}}
          autocomplete='off'
          inputmode='decimal'
          aria-label='Amount'
        />
      </div>
      <div class='currency-select'>
        <@fields.currency />
      </div>
    </div>
    <style scoped>
      .amount-row {
        /* the currency picker's height and type size */
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
        --pretui-field-message-font-size: var(--boxel-font-size-xs);

        display: flex;
        align-items: flex-start;
        gap: var(--boxel-sp-xs);
      }
      .amount-input {
        flex: 1;
        min-width: 0;
      }
      .currency-select {
        min-width: 6.25rem;
      }
    </style>
  </template>
}

export class AmountWithCurrency extends FieldDef {
  static displayName = 'Amount With Currency';

  @field amount = contains(NumberField);
  @field currency = contains(CurrencyField);

  static edit = Edit;
  static atom = View;
  static embedded = View;
}

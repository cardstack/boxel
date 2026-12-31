import NumberField, {
  deserializeForUI,
  serializeForUI,
} from '@cardstack/base/number';
import { TextInputValidator } from '@cardstack/base/text-input-validator';
import { FieldDef, field, contains, linksTo } from '@cardstack/base/card-api';
import { Component } from '@cardstack/base/card-api';
import { codeRef, NumberSerializer } from '@cardstack/runtime-common';
import { Currency } from './asset';
import { action } from '@ember/object';

// @ts-expect-error import.meta is valid ESM but TS detects .gts as CJS
const here: string = import.meta.url;

const currencyRef = codeRef(here, './asset', 'Currency');
import { BoxelSelect } from '@cardstack/boxel-ui/components';
import { Input } from '@cardstack/pretui/components/input';
import GlimmerComponent from '@glimmer/component';

interface MonetaryAmountAtomSignature {
  Element: HTMLSpanElement;
  Args: {
    model: MonetaryAmount | Partial<MonetaryAmount> | undefined;
  };
}

export class MonetaryAmountAtom extends GlimmerComponent<MonetaryAmountAtomSignature> {
  <template>{{@model.formattedAmount}}</template>
}

class Atom extends Component<typeof MonetaryAmount> {
  <template>{{@model.formattedAmount}}</template>
}
class Edit extends Component<typeof MonetaryAmount> {
  liveCurrencyQuery = this.args.context?.getCards(
    this,
    () => {
      return {
        filter: { type: currencyRef },
        sort: [{ on: currencyRef, by: 'name' }],
      };
    },
    () => [new URL('./', here).href],
  );

  get currencyOptions() {
    return (this.liveCurrencyQuery?.instances ?? []) as Currency[];
  }

  @action
  setAmount(val: number | null | undefined) {
    let newModel = new MonetaryAmount();
    if (val != null) {
      newModel.amount = val;
    }
    newModel.currency = this.args.model.currency as Currency;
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
  setCurrency(val: Currency | null) {
    if (!val) {
      return;
    }
    let newModel = new MonetaryAmount();
    newModel.amount = this.args.model.amount as number;
    newModel.currency = val;
    this.args.set(newModel);
  }

  <template>
    <div class='amount-row'>
      <div class='amount-input'>
        <Input
          @prefix={{@model.currency.sign}}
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
        <BoxelSelect
          @ariaLabel='Currency'
          @placeholder='Choose…'
          @options={{this.currencyOptions}}
          @selected={{@model.currency}}
          @onChange={{this.setCurrency}}
          @verticalPosition='below'
          as |item|
        >
          <div
            data-test-currency={{item.symbol}}
            class='currency-option'
            title={{item.name}}
          >
            {{#if item.logoURL}}
              <img
                src={{item.logoURL}}
                class='currency-logo'
                loading='lazy'
                aria-hidden='true'
              />
            {{/if}}
            {{item.symbol}}
          </div>
        </BoxelSelect>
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
        flex: none;
        min-width: 6.25rem;
      }
      .currency-option {
        white-space: nowrap;
      }
      .currency-logo {
        margin-inline-end: var(--boxel-sp-3xs);
        vertical-align: bottom;
        width: var(--boxel-icon-sm);
        height: var(--boxel-icon-sm);
      }
    </style>
  </template>
}

interface MonetaryAmountEmbeddedSignature {
  Element: HTMLDivElement;
  Args: {
    model: MonetaryAmount | Partial<MonetaryAmount> | undefined;
  };
}

export class MonetaryAmountEmbedded extends GlimmerComponent<MonetaryAmountEmbeddedSignature> {
  <template>
    <div class='monetary-amount'>
      {{@model.formattedAmount}}
      {{#if @model.currency.logoURL}}
        <img
          src={{@model.currency.logoURL}}
          class='icon'
          loading='lazy'
          aria-hidden='true'
        />
      {{/if}}
    </div>
    <style scoped>
      .monetary-amount {
        font: var(--boxel-font-lg);
      }
    </style>
  </template>
}

class MonetaryAmountEmbeddedFormat extends Component<typeof MonetaryAmount> {
  <template><MonetaryAmountEmbedded @model={{@model}} /></template>
}

export class MonetaryAmount extends FieldDef {
  static displayName = 'MonetaryAmount';

  @field amount = contains(NumberField);
  @field currency = linksTo(Currency);

  get formattedAmount() {
    return this.currency?.format(this.amount);
  }

  multiply(multiplier: number) {
    let newModel = new MonetaryAmount();
    newModel.amount = (this.amount || 0) * multiplier;
    newModel.currency = this.currency;
    return newModel;
  }

  static edit = Edit;
  static atom = Atom;
  static embedded = MonetaryAmountEmbeddedFormat;
}

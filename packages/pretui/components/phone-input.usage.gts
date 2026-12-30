// Pretui — PhoneInput usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { PhoneInput } from './phone-input';

class PhoneInputUsage extends Component {
  @tracked value = '';
  @tracked lastError: string | null = null;
  @tracked placeholder = '';
  @tracked disabled = false;
  @tracked required = false;
  setValue = (v: string) => (this.value = v);
  setError = (e: string | null) => (this.lastError = e);
  setPlaceholder = (v: string) => (this.placeholder = v);
  setDisabled = (v: boolean) => (this.disabled = v);
  setRequired = (v: boolean) => (this.required = v);
  get usage() {
    let bits = [`@value='${this.value}'`];
    if (this.required) bits.push('@required={{true}}');
    bits.push('@onInput={{this.setValue}}', '@onValidation={{this.setError}}');
    return `<PhoneInput ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='PhoneInput'
      @description='A phone field that checks the number, formats it when the user leaves the field, and reports it in E.164 form. A number without a leading + is read as a US number.'
      @source={{this.usage}}
    >
      <:example>
        <PhoneInput
          @value={{this.value}}
          @placeholder={{this.placeholder}}
          @disabled={{this.disabled}}
          @required={{this.required}}
          @onInput={{this.setValue}}
          @onValidation={{this.setError}}
        />
      </:example>
      <:api as |Args|>
        <Args.String
          @name='value'
          @optional={{true}}
          @value={{this.value}}
          @description='The current value passed to the input'
          @onInput={{this.setValue}}
        />
        <Args.String
          @name='placeholder'
          @defaultValue='Enter phone'
          @value={{this.placeholder}}
          @description='Empty input placeholder'
          @onInput={{this.setPlaceholder}}
        />
        <Args.Bool
          @name='disabled'
          @value={{this.disabled}}
          @onInput={{this.setDisabled}}
        />
        <Args.Bool
          @name='required'
          @value={{this.required}}
          @description='Empty input counts as invalid once required.'
          @onInput={{this.setRequired}}
        />
        <Args.String
          @name='controlId'
          @description="The input's id for label wiring — supplied by a wrapping Field's yielded controlId."
        />
        <Args.String
          @name='describedBy'
          @description='Ids of elements that describe the input, read before its error.'
        />
        <Args.Action
          @name='onInput'
          @description='Receives the number in E.164 form when it is valid, and the digits typed so far otherwise.'
        />
        <Args.Action
          @name='onValidation'
          @description='Receives what is wrong with the entry, or null, right after each onInput. Reported even before the field shows it.'
        />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_PHONE_INPUT: Record<string, unknown> = {
  PhoneInput: PhoneInputUsage,
};

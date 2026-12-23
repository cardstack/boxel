// Pretui — Checkbox usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { Checkbox } from './checkbox';

export class CheckboxUsage extends Component {
  @tracked checked = true;
  @tracked disabled = false;
  @tracked required = false;
  @tracked invalid = false;
  @tracked indeterminate = false;
  setChecked = (value: boolean) => (this.checked = value);
  setDisabled = (value: boolean) => (this.disabled = value);
  setRequired = (value: boolean) => (this.required = value);
  setInvalid = (value: boolean) => (this.invalid = value);
  setIndeterminate = (value: boolean) => (this.indeterminate = value);
  get usage() {
    let bits = [
      `@label='Include tasting notes'`,
      `@checked={{${this.checked}}}`,
    ];
    if (this.indeterminate) bits.push('@indeterminate={{true}}');
    if (this.required) bits.push('@required={{true}}');
    if (this.invalid) bits.push('@invalid={{true}}');
    if (this.disabled) bits.push('@disabled={{true}}');
    bits.push('@onCheckedChange={{this.setChecked}}');
    return `<Checkbox ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='Checkbox'
      @description='A native binary choice in Pretui cloth. The visible label and checked state travel together, and a click anywhere on the row ticks the box.'
      @source={{this.usage}}
    >
      <:example>
        <Checkbox
          @label='Include tasting notes'
          @checked={{this.checked}}
          @indeterminate={{this.indeterminate}}
          @required={{this.required}}
          @invalid={{this.invalid}}
          @disabled={{this.disabled}}
          @onCheckedChange={{this.setChecked}}
        />
      </:example>
      <:api as |Args|>
        <Args.Bool @name='checked' @value={{this.checked}} @onInput={{this.setChecked}} />
        <Args.String @name='label' @value='Include tasting notes' />
        <Args.Bool
          @name='indeterminate'
          @defaultValue={{false}}
          @value={{this.indeterminate}}
          @description='The mixed state of a select-all box, drawn as a bar. It stays until the owner clears it.'
          @onInput={{this.setIndeterminate}}
        />
        <Args.Bool
          @name='required'
          @defaultValue={{false}}
          @value={{this.required}}
          @description='Native required: the form will not submit while the box is unticked.'
          @onInput={{this.setRequired}}
        />
        <Args.Bool
          @name='invalid'
          @defaultValue={{false}}
          @value={{this.invalid}}
          @description='Sets aria-invalid and draws the box edge in --destructive-ink, unless disabled.'
          @onInput={{this.setInvalid}}
        />
        <Args.Bool
          @name='disabled'
          @defaultValue={{false}}
          @value={{this.disabled}}
          @onInput={{this.setDisabled}}
        />
        <Args.Action @name='onCheckedChange' @description='Receives the next boolean value.' />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_CHECKBOX: Record<string, unknown> = {
  Checkbox: CheckboxUsage,
};

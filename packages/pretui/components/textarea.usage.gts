// Pretui — Textarea usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { Textarea } from './textarea';
import { Field } from './field';

// ── Textarea ← input/usage.gts (textarea type) ───────────────────────────
// Input's control as a textarea (4rem min-height, vertical-only resize).
export class TextareaUsage extends Component {
  @tracked value = '';
  @tracked placeholder = 'Tell us more…';
  @tracked invalid = false;
  @tracked disabled = false;
  @tracked optional = false;
  @tracked helperText = '';
  @tracked errorMessage = 'This value is invalid.';
  @tracked announceErrors = false;
  setValue = (v: string) => (this.value = v);
  setPlaceholder = (v: string) => (this.placeholder = v);
  setInvalid = (v: boolean) => (this.invalid = v);
  setDisabled = (v: boolean) => (this.disabled = v);
  setOptional = (v: boolean) => (this.optional = v);
  setHelperText = (v: string) => (this.helperText = v);
  setErrorMessage = (v: string) => (this.errorMessage = v);
  setAnnounceErrors = (v: boolean) => (this.announceErrors = v);
  get usage() {
    let bits = [`@value='${this.value}'`];
    if (this.placeholder) bits.push(`@placeholder='${this.placeholder}'`);
    if (this.invalid) bits.push('@invalid={{true}}');
    if (this.optional) bits.push('@optional={{true}}');
    bits.push('@onInput={{this.setValue}}');
    return `<Textarea ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='Textarea'
      @description="Multi-line text entry — invalid state and error/helper rows in the kit's field style; vertical-only resize."
      @source={{this.usage}}
    >
      <:example>
        <Field @label='Notes' as |controlId|>
          <Textarea
            @controlId={{controlId}}
            @value={{this.value}}
            placeholder={{this.placeholder}}
            @invalid={{this.invalid}}
            disabled={{this.disabled}}
            @optional={{this.optional}}
            @helperText={{this.helperText}}
            @errorMessage={{this.errorMessage}}
            @announceErrors={{this.announceErrors}}
            @onInput={{this.setValue}}
          />
        </Field>
      </:example>
      <:api as |Args|>
        <Args.Base
          @name='controlId'
          @description="The textarea's id for label wiring — supplied by the wrapping Field's yielded controlId."
        />
        <Args.String
          @name='value'
          @value={{this.value}}
          @onInput={{this.setValue}}
        />
        <Args.String
          @name='placeholder'
          @value={{this.placeholder}}
          @onInput={{this.setPlaceholder}}
        />
        <Args.Bool
          @name='invalid'
          @value={{this.invalid}}
          @description='Paints the destructive ring and enables the errorMessage row.'
          @onInput={{this.setInvalid}}
        />
        <Args.Bool
          @name='disabled'
          @value={{this.disabled}}
          @onInput={{this.setDisabled}}
        />
        <Args.Bool
          @name='optional'
          @value={{this.optional}}
          @description='Shows the Optional label above the field; @required hides it.'
          @onInput={{this.setOptional}}
        />
        <Args.String
          @name='errorMessage'
          @value={{this.errorMessage}}
          @description='Error row under the control; renders only while @invalid.'
          @onInput={{this.setErrorMessage}}
        />
        <Args.Bool
          @name='announceErrors'
          @value={{this.announceErrors}}
          @description='Announce the error row when it appears, through a polite live region. For an error set on blur or a submit, or one of a few fixed messages shown while an entry is invalid, never for text that changes with each keystroke.'
          @onInput={{this.setAnnounceErrors}}
        />
        <Args.String
          @name='helperText'
          @value={{this.helperText}}
          @description='Helper row under the control.'
          @onInput={{this.setHelperText}}
        />
        <Args.Action
          @name='onInput'
          @description='Receives the changed value as a string'
        />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_TEXTAREA: Record<string, unknown> = {
  Textarea: TextareaUsage,
};

// Pretui — Input usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { Input as PretuiInput } from './input';
import type { InputType } from './input';
import { Field } from './field';
import { Select } from './select';
import { Button } from './button';
import LinkIcon from '@cardstack/boxel-icons/link';

const INPUT_TYPES: InputType[] = [
  'text',
  'email',
  'password',
  'number',
  'search',
  'url',
  'date',
];
const PAIR_OPTIONS = ['Draft', 'In review', 'Published'].map((label) => ({
  value: label,
  label,
}));

// ── Input ← input/usage.gts ──────────────────────────────────────────────
// The message rows belong to the component itself (@helperText /
// @errorMessage / @required / @optional); the wrapping Field still owns the
// label.
// Dropped knobs: @min / @max (native attrs — splat them), @bottomTreatment (single rounded shape), @size (single 28px
// control height), @onKeyPress / @onFocus / @onBlur (use native event
// splatting), textarea type (separate Textarea component), checkbox type
// (separate Checkbox component).
export class InputUsage extends Component {
  typeOptions = INPUT_TYPES;
  pairOptions = PAIR_OPTIONS;
  @tracked value = '';
  @tracked type: InputType = 'text';
  @tracked placeholder = 'Please enter';
  @tracked invalid = false;
  @tracked disabled = false;
  @tracked readonly = false;
  @tracked label = 'Full name';
  @tracked helperText = '';
  @tracked errorMessage = 'This value is invalid.';
  @tracked prefix = '';
  @tracked suffix = '';
  @tracked announceErrors = false;
  @tracked required = false;
  @tracked optionalArg = false;
  setValue = (v: string) => (this.value = v);
  setType = (v: InputType) => (this.type = v);
  setPlaceholder = (v: string) => (this.placeholder = v);
  setInvalid = (v: boolean) => (this.invalid = v);
  setDisabled = (v: boolean) => (this.disabled = v);
  setReadonly = (v: boolean) => (this.readonly = v);
  setLabel = (v: string) => (this.label = v);
  setHelperText = (v: string) => (this.helperText = v);
  setErrorMessage = (v: string) => (this.errorMessage = v);
  setPrefix = (v: string) => (this.prefix = v);
  setSuffix = (v: string) => (this.suffix = v);
  setAnnounceErrors = (v: boolean) => (this.announceErrors = v);
  setRequired = (v: boolean) => (this.required = v);
  setOptionalArg = (v: boolean) => (this.optionalArg = v);
  get usage() {
    let bits = [`@value='${this.value}'`];
    if (this.type !== 'text') bits.push(`@type='${this.type}'`);
    if (this.prefix) bits.push(`@prefix='${this.prefix}'`);
    if (this.suffix) bits.push(`@suffix='${this.suffix}'`);
    if (this.placeholder) bits.push(`@placeholder='${this.placeholder}'`);
    if (this.invalid) bits.push('@invalid={{true}}');
    if (this.disabled) bits.push('@disabled={{true}}');
    if (this.readonly) bits.push('@readonly={{true}}');
    bits.push('@onInput={{this.setValue}}');
    return `<Input ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='Input'
      @description="Single-line text field — invalid state, error and helper rows, optional indicator — in the kit's field style. Supports text, email, password, number, search, url, and date types."
      @source={{this.usage}}
    >
      <:example>
        <Field @label={{this.label}} as |controlId|>
          <PretuiInput
            @controlId={{controlId}}
            @value={{this.value}}
            @type={{this.type}}
            @placeholder={{this.placeholder}}
            @invalid={{this.invalid}}
            @disabled={{this.disabled}}
            @readonly={{this.readonly}}
            @prefix={{this.prefix}}
            @suffix={{this.suffix}}
            @helperText={{this.helperText}}
            @errorMessage={{this.errorMessage}}
            @announceErrors={{this.announceErrors}}
            @required={{this.required}}
            @optional={{this.optionalArg}}
            @onInput={{this.setValue}}
          />
        </Field>
        <p class='pretui-demo-readout' data-test-input-readout>
          type = {{this.type}} · value = “{{this.value}}”
        </p>
        {{! Input and Select share one field style; disabled applies to both }}
        <div class='pretui-demo-pair' data-test-input-select-pair>
          <Field @label='Input' as |controlId|>
            <PretuiInput
              @controlId={{controlId}}
              @type={{this.type}}
              @placeholder={{this.placeholder}}
              @disabled={{this.disabled}}
            />
          </Field>
          <Field @label='Select' as |controlId|>
            <Select
              @controlId={{controlId}}
              @options={{this.pairOptions}}
              @placeholder={{this.placeholder}}
              @disabled={{this.disabled}}
            />
          </Field>
        </div>
        {{! the blocks take an icon or a button where the arguments take text }}
        <div class='pretui-demo-blocks' data-test-input-blocks>
          <Field @label='Image URL' as |controlId|>
            <PretuiInput
              @controlId={{controlId}}
              @placeholder='Paste image URL…'
              @disabled={{this.disabled}}
            >
              <:prefix>
                <LinkIcon width='14' height='14' aria-hidden='true' />
              </:prefix>
              <:suffix>
                <Button
                  @tone='primary'
                  @appearance='plain'
                  @disabled={{this.disabled}}
                >Add</Button>
              </:suffix>
            </PretuiInput>
          </Field>
        </div>
      </:example>
      <:api as |Args|>
        <Args.Base
          @name='controlId'
          @description="The input's id for label wiring — supplied by the wrapping Field's yielded controlId; replaces boxel-ui's @id."
        />
        <Args.String
          @name='type'
          @value={{this.type}}
          @options={{this.typeOptions}}
          @defaultValue='text'
          @description='Native input type — pick number or password to see the control change shape.'
          @onInput={{this.setType}}
        />
        <Args.String
          @name='value'
          @value={{this.value}}
          @onInput={{this.setValue}}
        />
        <Args.String
          @name='prefix'
          @value={{this.prefix}}
          @description='Fixed text before the entry, inside the field, such as $ or https://. A long one is cut from its start.'
          @onInput={{this.setPrefix}}
        />
        <Args.String
          @name='suffix'
          @value={{this.suffix}}
          @description='Fixed text after the entry, inside the field, such as kg or .example.com. A long one is cut from its end.'
          @onInput={{this.setSuffix}}
        />
        <Args.Yield
          @name='prefix'
          @description='An icon or a button before the entry, in place of @prefix.'
        />
        <Args.Yield
          @name='suffix'
          @description="An icon or a button after the entry, in place of @suffix, such as a form's submit."
        />
        <Args.Bool
          @name='invalid'
          @value={{this.invalid}}
          @description="The validation state of the input — boxel-ui's @state enum, now a boolean."
          @onInput={{this.setInvalid}}
        />
        <Args.Bool
          @name='disabled'
          @value={{this.disabled}}
          @onInput={{this.setDisabled}}
        />
        <Args.Bool
          @name='readonly'
          @value={{this.readonly}}
          @description='Native readonly: focusable and copyable, not dimmed.'
          @onInput={{this.setReadonly}}
        />
        <Args.String
          @name='errorMessage'
          @value={{this.errorMessage}}
          @description="Error row under the control — boxel-ui's @errorMessage; renders only while @invalid."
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
          @description="Helper row under the control — boxel-ui's @helperText."
          @onInput={{this.setHelperText}}
        />
        <Args.Bool
          @name='required'
          @value={{this.required}}
          @description='Native required; also suppresses the optional indicator.'
          @onInput={{this.setRequired}}
        />
        <Args.Bool
          @name='optional'
          @value={{this.optionalArg}}
          @description="Renders boxel-ui's 'Optional' indicator above the control."
          @onInput={{this.setOptionalArg}}
        />
        <Args.String
          @name='placeholder'
          @value={{this.placeholder}}
          @description='Placeholder text'
          @onInput={{this.setPlaceholder}}
        />
        <Args.String
          @name='label'
          @value={{this.label}}
          @description='Field label — set on the wrapping Field, not on Input.'
          @onInput={{this.setLabel}}
        />
        <Args.Action
          @name='onInput'
          @description='Receives the changed value as a string'
        />
      </:api>
    </FreestyleUsage>
    <style scoped>
      .pretui-demo-pair {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
        gap: var(--boxel-sp-sm);
        margin-block-start: var(--boxel-sp);
      }
      .pretui-demo-blocks {
        margin-block-start: var(--boxel-sp);
      }
      .pretui-demo-readout {
        margin: 8px 0 0;
        font-family: var(--font-mono);
        font-size: var(--text-ui-xs, 11px);
        color: var(--muted-foreground);
      }
    </style>
  </template>
}

export const DEMOS_INPUT: Record<string, unknown> = {
  Input: InputUsage,
};

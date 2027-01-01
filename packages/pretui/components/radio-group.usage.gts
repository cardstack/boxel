// Pretui — RadioGroup usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { RadioGroup } from './radio-group';
import type { RadioGroupOrientation, RadioGroupSize, RadioGroupVariant } from './radio-group';

const BREAKFAST_OPTIONS = [
  { value: 'eggs', label: 'Eggs' },
  { value: 'tofu', label: 'Tofu' },
  { value: 'strawberry', label: 'Strawberry' },
];
const BREAKFAST_VALUES = BREAKFAST_OPTIONS.map((o) => o.value);
// ── RadioGroup ← radio-input/usage.gts ───────────────────────────────────
// Dropped knobs: @hideRadio (use SegmentedControl), @spacing, the item yield
// block (options render their labels directly), boxel-ui's @variant and
// @radioBackgroundColor / @radioBorderColor / @radioHighlightColor (theme
// tokens own the palette). @groupDescription is @label, and @hideBorder is
// the default look, `plain`; @variant='outlined' draws the borders.
const ORIENTATIONS: RadioGroupOrientation[] = ['vertical', 'horizontal'];
const VARIANTS: RadioGroupVariant[] = ['plain', 'outlined'];
const SIZES: RadioGroupSize[] = ['s', 'm'];

export class RadioGroupUsage extends Component {
  breakfastOptions = BREAKFAST_OPTIONS;
  breakfastValues = BREAKFAST_VALUES;
  @tracked value = 'eggs';
  orientations = ORIENTATIONS;
  variants = VARIANTS;
  sizes = SIZES;
  @tracked label = 'Breakfast';
  @tracked orientation: RadioGroupOrientation = 'vertical';
  @tracked variant: RadioGroupVariant = 'plain';
  @tracked size: RadioGroupSize = 'm';
  @tracked required = false;
  @tracked invalid = false;
  @tracked disabled = false;
  setValue = (v: string) => (this.value = v);
  setLabel = (v: string) => (this.label = v);
  setOrientation = (v: string) => (this.orientation = v as RadioGroupOrientation);
  setVariant = (v: string) => (this.variant = v as RadioGroupVariant);
  setSize = (v: string) => (this.size = v as RadioGroupSize);
  setRequired = (v: boolean) => (this.required = v);
  setInvalid = (v: boolean) => (this.invalid = v);
  setDisabled = (v: boolean) => (this.disabled = v);
  get usage() {
    let bits = [`@label='${this.label}'`, '@options={{this.items}}', `@value='${this.value}'`];
    if (this.orientation !== 'vertical') bits.push(`@orientation='${this.orientation}'`);
    if (this.variant !== 'plain') bits.push(`@variant='${this.variant}'`);
    if (this.size !== 'm') bits.push(`@size='${this.size}'`);
    if (this.required) bits.push('@required={{true}}');
    if (this.invalid) bits.push('@invalid={{true}}');
    if (this.disabled) bits.push('@disabled={{true}}');
    bits.push('@onValueChange={{this.setValue}}');
    return `<RadioGroup ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='RadioGroup'
      @description='Radio input'
      @source={{this.usage}}
    >
      <:example>
        <RadioGroup
          @options={{this.breakfastOptions}}
          @value={{this.value}}
          @label={{this.label}}
          @orientation={{this.orientation}}
          @variant={{this.variant}}
          @size={{this.size}}
          @required={{this.required}}
          @invalid={{this.invalid}}
          @disabled={{this.disabled}}
          @onValueChange={{this.setValue}}
        />
      </:example>
      <:api as |Args|>
        <Args.Object
          @name='options'
          @description="Items which will be represented by radio buttons. Each should have a unique 'value' attribute; per-option disabled via option.disabled."
          @value={{this.breakfastOptions}}
        />
        <Args.String
          @name='value'
          @optional={{true}}
          @value={{this.value}}
          @options={{this.breakfastValues}}
          @description="The id of the currently checked/selected item — boxel-ui's @checkedId."
          @onInput={{this.setValue}}
        />
        <Args.String
          @name='label'
          @optional={{true}}
          @value={{this.label}}
          @description="The group's accessible name, when no visible label element points at it."
          @onInput={{this.setLabel}}
        />
        <Args.String
          @name='name'
          @optional={{true}}
          @description='The form field the radios submit under; a generated name groups them otherwise.'
        />
        <Args.String
          @name='orientation'
          @optional={{true}}
          @defaultValue='vertical'
          @value={{this.orientation}}
          @options={{this.orientations}}
          @description='Stacks the options, or sets them in a row that wraps.'
          @onInput={{this.setOrientation}}
        />
        <Args.String
          @name='variant'
          @optional={{true}}
          @defaultValue='plain'
          @value={{this.variant}}
          @options={{this.variants}}
          @description='Just the radio and its label, or a border around each option, --primary on the chosen one.'
          @onInput={{this.setVariant}}
        />
        <Args.String
          @name='size'
          @optional={{true}}
          @defaultValue='m'
          @value={{this.size}}
          @options={{this.sizes}}
          @description='The text and padding of outlined options; s is compact.'
          @onInput={{this.setSize}}
        />
        <Args.Bool
          @name='required'
          @optional={{true}}
          @defaultValue='false'
          @value={{this.required}}
          @description='Native required: the form will not submit until an option is chosen.'
          @onInput={{this.setRequired}}
        />
        <Args.Bool
          @name='invalid'
          @optional={{true}}
          @defaultValue='false'
          @value={{this.invalid}}
          @description='Sets aria-invalid on the group and draws a 2px error edge on each radio, unless disabled.'
          @onInput={{this.setInvalid}}
        />
        <Args.Bool
          @name='disabled'
          @optional={{true}}
          @defaultValue='false'
          @value={{this.disabled}}
          @description='Whether selection is disabled'
          @onInput={{this.setDisabled}}
        />
        <Args.Action
          @name='onValueChange'
          @description="Receives the selected option's value as a string."
        />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_RADIO_GROUP: Record<string, unknown> = {
  RadioGroup: RadioGroupUsage,
};

// Pretui — Switch usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { Switch } from './switch';
import { PRETUI_SIZES, type PretuiSize } from '../pretui-primitives';

const SIZES = [...PRETUI_SIZES];

// ── Switch ← switch/usage.gts ────────────────────────────────────────────
// Dropped knobs: @checkedIcon / @uncheckedIcon (put glyphs beside the switch).
export class SwitchUsage extends Component {
  @tracked checkedVal = false;
  @tracked disabled = false;
  @tracked label = 'Notifications';
  @tracked size = 'm';
  setChecked = (v: boolean) => (this.checkedVal = v);
  setDisabled = (v: boolean) => (this.disabled = v);
  setLabel = (v: string) => (this.label = v);
  setSize = (v: string) => (this.size = v);
  get sizeVal() {
    return this.size as PretuiSize;
  }
  get usage() {
    let bits = [`@checked={{${this.checkedVal}}}`];
    if (this.label) bits.push(`@label='${this.label}'`);
    if (this.size !== 'm') bits.push(`@size='${this.size}'`);
    if (this.disabled) bits.push('@disabled={{true}}');
    bits.push('@onCheckedChange={{this.setChecked}}');
    return `<Switch ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='Switch'
      @description='A switch is a component that allows the user to switch a setting on or off.'
      @source={{this.usage}}
    >
      <:example>
        <Switch
          @checked={{this.checkedVal}}
          @label={{this.label}}
          @size={{this.sizeVal}}
          @disabled={{this.disabled}}
          @onCheckedChange={{this.setChecked}}
        />
      </:example>
      <:api as |Args|>
        <Args.Bool
          @name='checked'
          @defaultValue={{false}}
          @value={{this.checkedVal}}
          @description="Controlled on/off state — boxel-ui's @isEnabled."
          @onInput={{this.setChecked}}
        />
        <Args.String
          @name='label'
          @value={{this.label}}
          @description='The accessible name, read but not shown. Leave it out when a label element, Field or aria-labelledby names the switch.'
          @onInput={{this.setLabel}}
        />
        <Args.String
          @name='size'
          @value={{this.size}}
          @options={{SIZES}}
          @defaultValue='m'
          @description='Sets the font-size, as on Button; the track and thumb are in em. m is a 30×18px track.'
          @onInput={{this.setSize}}
        />
        <Args.Bool
          @name='disabled'
          @defaultValue={{false}}
          @value={{this.disabled}}
          @onInput={{this.setDisabled}}
        />
        <Args.Action
          @name='onCheckedChange'
          @description="Receives the next checked state as a boolean — boxel-ui's @onChange."
        />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_SWITCH: Record<string, unknown> = {
  Switch: SwitchUsage,
};

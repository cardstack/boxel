// Pretui — StatusIcon usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { StatusIcon, STATUS_ICON_TONES } from './status-icon';
import type { StatusIconState, StatusIconStyle, StatusIconTone } from './status-icon';

const STYLES: StatusIconStyle[] = ['filled', 'outline'];

export class StatusIconUsage extends Component {
  @tracked tone: StatusIconTone | StatusIconState = 'success';
  @tracked style: StatusIconStyle = 'filled';
  @tracked label = '';
  setTone = (v: string) => (this.tone = v as StatusIconTone | StatusIconState);
  setStyle = (v: string) => (this.style = v as StatusIconStyle);
  setLabel = (v: string) => (this.label = v);
  get usage() {
    let bits = [`@tone='${this.tone}'`];
    if (this.style !== 'filled') bits.push(`@style='${this.style}'`);
    if (this.label) bits.push(`@label='${this.label}'`);
    return `<StatusIcon ${bits.join(' ')} />`;
  }
  <template>
    <FreestyleUsage
      @name='StatusIcon'
      @description='The icon for a status. An outcome comes in a filled and an outline set; running, pending, skipped and unknown are always outlined.'
      @source={{this.usage}}
    >
      <:example>
        <StatusIcon @tone={{this.tone}} @style={{this.style}} @label={{this.label}} />
      </:example>
      <:api as |Args|>
        <Args.String @name='tone' @options={{STATUS_ICON_TONES}} @value={{this.tone}} @defaultValue='info' @onInput={{this.setTone}} />
        <Args.String
          @name='style'
          @options={{STYLES}}
          @value={{this.style}}
          @description='Outline draws the icon with no background.'
          @defaultValue='filled'
          @onInput={{this.setStyle}}
        />
        <Args.String
          @name='label'
          @value={{this.label}}
          @description='The status in words, for an icon with no text beside it. Without it the icon is hidden from assistive technology.'
          @onInput={{this.setLabel}}
        />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_STATUS_ICON: Record<string, unknown> = {
  StatusIcon: StatusIconUsage,
};

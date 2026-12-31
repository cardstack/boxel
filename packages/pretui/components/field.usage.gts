// Pretui — Field usage page.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { FreestyleUsage } from './freestyle-usage';
import { CUE_TONES } from './cue';
import { Field } from './field';
import type { FieldStatusIcon } from './field';
import type { StatusIconStyle } from './status-icon';
import { Input } from './input';

const ICON_STYLES = ['filled', 'outline'];
const STATUS_ICONS: FieldStatusIcon[] = ['message', 'field', 'none'];

// ── Field ← field-container/usage.gts ────────────────────────────────────
// Dropped knobs: @tag (Field renders a fixed div wrapper), @fieldId (a
// controlId is generated and yielded instead), @icon (no icon slot),
// @vertical (Field is vertical-only by design), @inline (no compact
// horizontal layout), @horizontalLabelSize / @labelFontSize (no horizontal
// label column), @centeredDisplay (no centered display mode).
export class FieldUsage extends Component {
  @tracked label = 'Full Name of the Issuer';
  @tracked hint = 'As printed on the certificate';
  @tracked error = '';
  @tracked status = '';
  @tracked statusTone = 'neutral';
  @tracked statusIcon: FieldStatusIcon = 'message';
  @tracked statusIconStyle: StatusIconStyle = 'filled';
  @tracked value = 'Gary Walker';
  setLabel = (v: string) => (this.label = v);
  setHint = (v: string) => (this.hint = v);
  setError = (v: string) => (this.error = v);
  setStatus = (v: string) => (this.status = v);
  setStatusTone = (v: string) => (this.statusTone = v);
  setStatusIcon = (v: string) => (this.statusIcon = v as FieldStatusIcon);
  setStatusIconStyle = (v: string) => (this.statusIconStyle = v as StatusIconStyle);
  setValue = (v: string) => (this.value = v);
  get statusToneArg() {
    return this.statusTone as (typeof CUE_TONES)[number];
  }
  get usage() {
    let bits = [`@label='${this.label}'`];
    if (this.hint) bits.push(`@hint='${this.hint}'`);
    if (this.error) bits.push(`@error='${this.error}'`);
    if (this.status) bits.push(`@status='${this.status}'`);
    if (this.status || this.statusTone !== 'neutral') {
      bits.push(`@statusTone='${this.statusTone}'`);
    }
    if (this.statusIcon !== 'message') {
      bits.push(`@statusIcon='${this.statusIcon}'`);
    }
    if (this.statusIconStyle !== 'filled') {
      bits.push(`@statusIconStyle='${this.statusIconStyle}'`);
    }
    return `<Field ${bits.join(' ')} as |controlId|>…</Field>`;
  }
  <template>
    <FreestyleUsage
      @name='Field'
      @description='Form-field wrapper that pairs a label with its input control, plus helper text and validation messages — the standard layout primitive for form rows.'
      @source={{this.usage}}
    >
      <:example>
        <Field
          @label={{this.label}}
          @hint={{this.hint}}
          @error={{this.error}}
          @status={{this.status}}
          @statusTone={{this.statusToneArg}}
          @statusIcon={{this.statusIcon}}
          @statusIconStyle={{this.statusIconStyle}}
          as |controlId|
        >
          <Input
            @controlId={{controlId}}
            @value={{this.value}}
            @onInput={{this.setValue}}
          />
        </Field>
      </:example>
      <:api as |Args|>
        <Args.String
          @name='label'
          @value={{this.label}}
          @description='field label'
          @onInput={{this.setLabel}}
        />
        <Args.String
          @name='hint'
          @value={{this.hint}}
          @description='Helper text on the reserved message line — no layout shift when it appears.'
          @onInput={{this.setHint}}
        />
        <Args.String
          @name='error'
          @value={{this.error}}
          @description='Error message — replaces hint on the reserved message line and paints the inner input invalid.'
          @onInput={{this.setError}}
        />
        <Args.String
          @name='status'
          @value={{this.status}}
          @description='A polite status, such as Saved. An error replaces it, and it replaces the hint.'
          @onInput={{this.setStatus}}
        />
        <Args.String
          @name='statusTone'
          @options={{CUE_TONES}}
          @value={{this.statusTone}}
          @description='The tone of the status. With no status or error text, its icon shows inside the control.'
          @defaultValue='info'
          @onInput={{this.setStatusTone}}
        />
        <Args.String
          @name='statusIcon'
          @options={{STATUS_ICONS}}
          @value={{this.statusIcon}}
          @description='Where the icon goes: by the message, or inside the control when there is no message; always inside the control; or nowhere.'
          @defaultValue='message'
          @onInput={{this.setStatusIcon}}
        />
        <Args.String
          @name='statusIconStyle'
          @options={{ICON_STYLES}}
          @value={{this.statusIconStyle}}
          @description='Outline draws the icon with no background.'
          @defaultValue='filled'
          @onInput={{this.setStatusIconStyle}}
        />
        <Args.Yield
          @description="Yield value or form field; yields the generated controlId — wire it to the control's @controlId for label association."
        />
      </:api>
    </FreestyleUsage>
  </template>
}

export const DEMOS_FIELD: Record<string, unknown> = {
  Field: FieldUsage,
};

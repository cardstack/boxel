import { Component, primitive, FieldDef } from './card-api';
import GlimmerComponent from '@glimmer/component';
import { format, parseISO, isValid } from 'date-fns';
import { concat } from '@ember/helper';
import { action } from '@ember/object';
import { on } from '@ember/modifier';
import { tracked } from '@glimmer/tracking';
import { fieldLabel } from './helpers/field-label';
import { formatDateTime } from '@cardstack/boxel-ui/helpers';
import { eq, not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { Input } from '@cardstack/pretui/components/input';
import { TimeInput } from '@cardstack/pretui/components/time-input';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import CalendarClockIcon from '@cardstack/boxel-icons/calendar-clock';
import {
  fieldSerializer,
  DatetimeSerializer,
  isValidDate,
} from '@cardstack/runtime-common';
import { formatDateTimeForMarkdown } from './markdown-helpers';
import { Countdown } from './components/countdown';
import { Timeline } from './components/timeline';
import { TimeAgo } from './components/time-ago';
import { ExpirationWarning } from './components/expiration-warning';

// The Intl API is supported in all modern browsers. In older ones, we polyfill
// it in the application route at app startup.
const Format = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour12: true,
  hour: 'numeric',
  minute: '2-digit',
});

const { datetimeFormat } = DatetimeSerializer;

interface DateTimeFieldConfiguration {
  presentation?:
    | 'standard'
    | 'countdown'
    | 'timeAgo'
    | 'timeline'
    | 'expirationWarning';
  preset?: 'tiny' | 'short' | 'medium' | 'long';
  format?: string;
  countdownOptions?: {
    label?: string;
    showControls?: boolean;
  };
  timeAgoOptions?: {
    eventLabel?: string;
    updateInterval?: number;
  };
  timelineOptions?: {
    eventName?: string;
    status?: 'complete' | 'active' | 'pending';
  };
  expirationOptions?: {
    itemName?: string;
  };
}

interface ViewSignature {
  Args: {
    model: Date | null | undefined;
    configuration?: unknown;
  };
}

class View extends GlimmerComponent<ViewSignature> {
  <template>{{this.formatted}}</template>
  get formatted() {
    if (this.args.model == null) {
      return '[no date-time]';
    }
    if (!isValidDate(this.args.model)) {
      return '[invalid date-time]';
    }
    return Format.format(this.args.model);
  }
}

class EmbeddedView extends GlimmerComponent<ViewSignature> {
  get config(): DateTimeFieldConfiguration | undefined {
    return this.args.configuration as DateTimeFieldConfiguration | undefined;
  }

  get presentationMode() {
    return this.config?.presentation ?? 'standard';
  }

  get displayValue() {
    if (!this.args.model) return 'No date/time set';
    try {
      const date = new Date(String(this.args.model));
      const preset = this.config?.preset || 'medium';
      const customFormat = this.config?.format;
      return formatDateTime(date, {
        kind: 'datetime',
        preset: customFormat ? undefined : preset,
        format: customFormat,
        fallback: 'Invalid date/time',
      });
    } catch {
      return String(this.args.model);
    }
  }

  <template>
    {{#if (eq this.presentationMode 'countdown')}}
      <Countdown @model={{@model}} @config={{this.config}} />
    {{else if (eq this.presentationMode 'timeAgo')}}
      <TimeAgo @model={{@model}} @config={{this.config}} />
    {{else if (eq this.presentationMode 'timeline')}}
      <Timeline @model={{@model}} @config={{this.config}} />
    {{else if (eq this.presentationMode 'expirationWarning')}}
      <ExpirationWarning @model={{@model}} @config={{this.config}} />
    {{else if this.config}}
      <div class='datetime-embedded' data-test-datetime-embedded>
        <span class='datetime-value'>{{this.displayValue}}</span>
      </div>
    {{else}}
      <View @model={{@model}} />
    {{/if}}

    <style scoped>
      .datetime-embedded {
        display: flex;
        align-items: center;
      }

      .datetime-value {
        font-weight: 500;
      }
    </style>
  </template>
}

class AtomView extends GlimmerComponent<ViewSignature> {
  get displayValue() {
    if (!this.args.model) return 'No date/time';
    try {
      const date = new Date(String(this.args.model));
      const config = this.args.configuration as
        | DateTimeFieldConfiguration
        | undefined;
      const preset = config?.preset || 'short';
      const customFormat = config?.format;
      return formatDateTime(date, {
        kind: 'datetime',
        preset: customFormat ? undefined : preset,
        format: customFormat,
        fallback: 'Invalid date',
      });
    } catch {
      return String(this.args.model);
    }
  }

  <template>
    {{#if @configuration}}
      <span class='datetime-atom' data-test-datetime-atom>
        <CalendarClockIcon class='datetime-icon' />
        <span class='datetime-value'>{{this.displayValue}}</span>
      </span>
    {{else}}
      <View @model={{@model}} />
    {{/if}}

    <style scoped>
      .datetime-atom {
        display: inline-flex;
        align-items: center;
        gap: 0.375rem;
        padding: 0.25rem 0.5rem;
        background: var(--primary, #3b82f6);
        color: var(--primary-foreground, #ffffff);
        border-radius: var(--radius, 0.375rem);
        font-size: 0.8125rem;
        font-weight: 500;
      }

      .datetime-icon {
        width: 0.875rem;
        height: 0.875rem;
        flex-shrink: 0;
      }

      .datetime-value {
        white-space: nowrap;
      }
    </style>
  </template>
}

class DateTimeFieldEdit extends Component<typeof DateTimeField> {
  // A time the field can't store yet: one typed before any date, kept across
  // a cleared date, or '' while it is being retyped. It holds only while the
  // stored value is the one it was typed against, so a change from outside
  // the form shows instead.
  @tracked heldTime: string | undefined;
  @tracked heldFor: number | null = null;

  <template>
    <Field @reserveMessage={{false}} class='datetime-field-edit'>
      <:default as |controlId|>
        <VisuallyHidden>
          <label for={{controlId}}>{{this.label}} date</label>
        </VisuallyHidden>
        <div class='datetime-inputs'>
          <div class='date-part'>
            <Input
              @type='date'
              @controlId={{controlId}}
              @value={{this.datePart}}
              @onInput={{this.setDate}}
              @disabled={{not @canEdit}}
              max='9999-12-31'
              data-test-datetime-field-editor
            />
          </div>
          <TimeInput
            @value={{this.timePart}}
            @onValueChange={{this.setTime}}
            @label={{concat this.label ' time'}}
            @hourCycle='12'
            @disabled={{not @canEdit}}
            class='time-part'
            {{on 'focusout' this.endRetype}}
            data-test-datetime-field-time
          />
        </div>
      </:default>
    </Field>
    <style scoped>
      /* the app's full control size, beside the edit form's other inputs */
      .datetime-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      /* TimeInput has no size knob of its own, so these set the sizes it
         reads, on it alone */
      .time-part {
        --control-h: var(--boxel-form-control-height);
        --text-ui-md: var(--boxel-font-size-sm);
      }
      .datetime-inputs {
        justify-self: stretch;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .date-part {
        flex: 1 1 10rem;
      }
    </style>
  </template>

  // The form labels the field with an element that names no control, so
  // each part names itself in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'DateTime');
  }

  get formatted() {
    if (!this.args.model || !isValidDate(this.args.model)) {
      return;
    }
    return format(this.args.model, datetimeFormat);
  }

  get storedKey() {
    return this.formatted ? this.args.model!.getTime() : null;
  }

  get held() {
    return this.heldFor === this.storedKey ? this.heldTime : undefined;
  }

  get storedTime() {
    return this.formatted?.slice(11, 16);
  }

  get datePart() {
    return this.formatted?.slice(0, 10) ?? '';
  }

  get timePart() {
    let held = this.held;
    return held === '' ? '' : (this.storedTime ?? held ?? '');
  }

  private hold(time: string | undefined, key: number | null) {
    this.heldTime = time;
    this.heldFor = key;
  }

  // A date with no time yet starts at midnight, and a time being retyped
  // leaves the stored time on a new date. Clearing the date clears the field
  // but keeps its time for the next date.
  @action setDate(date: string) {
    if (!date) {
      this.hold(this.timePart || this.storedTime, null);
      this.args.set(null);
      return;
    }
    let held = this.held;
    let parsed = parseISO(`${date}T${held || this.storedTime || '00:00'}`);
    if (isValid(parsed)) {
      this.args.set(parsed);
      this.hold(undefined, parsed.getTime());
    }
  }

  // An incomplete time reports '', which leaves the stored time alone.
  @action setTime(time: string) {
    let date = this.datePart;
    let parsed = parseISO(`${date}T${time}`);
    if (time && date && isValid(parsed)) {
      this.args.set(parsed);
      this.hold(undefined, parsed.getTime());
    } else {
      this.hold(time, this.storedKey);
    }
  }

  // A time left empty or unfinished when focus leaves the time control isn't
  // stored, so the stored time shows again.
  @action endRetype(event: Event) {
    let control = event.currentTarget as HTMLElement;
    let next = (event as FocusEvent).relatedTarget as Node | null;
    if (control.contains(next)) {
      return;
    }
    // With nowhere to go, focus that stays on a segment, as when the window
    // loses focus, isn't leaving.
    let root = control.getRootNode() as Document | ShadowRoot;
    if (!next && control.contains(root.activeElement)) {
      return;
    }
    if (this.held === '' && this.storedTime) {
      this.hold(undefined, this.storedKey);
    }
  }
}

export default class DateTimeField extends FieldDef {
  static displayName = 'DateTime';
  static icon = CalendarClockIcon;
  static [primitive]: Date;
  static [fieldSerializer] = 'datetime';

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <EmbeddedView @model={{@model}} @configuration={{@configuration}} />
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    <template>
      <AtomView @model={{@model}} @configuration={{@configuration}} />
    </template>
  };

  // CS-10786: consistent markdown-escaped date+time output.
  static markdown = class Markdown extends Component<typeof this> {
    get formatted() {
      return formatDateTimeForMarkdown(this.args.model);
    }
    <template>{{this.formatted}}</template>
  };

  static edit = DateTimeFieldEdit;
}

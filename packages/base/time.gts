import { FieldDef, Component, field, contains } from './card-api';
import StringField from './string';
import { action } from '@ember/object';
import { fieldLabel } from './helpers/field-label';
import { formatDateTime } from '@cardstack/boxel-ui/helpers';
import { eq, not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { TimeInput } from '@cardstack/pretui/components/time-input';
import ClockIcon from '@cardstack/boxel-icons/clock';
import { TimeSlots } from './components/time-slots';
import { nowDate } from './helpers/clock';

interface TimeConfiguration {
  presentation?: 'standard' | 'timeSlots';
  hourCycle?: 'h11' | 'h12' | 'h23' | 'h24';
  timeStyle?: 'short' | 'medium' | 'long';
  timeSlotsOptions?: {
    availableSlots?: string[];
  };
}

class TimeFieldEdit extends Component<typeof TimeField> {
  // The time is a group of segments no <label for> can point at, so it names
  // itself in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Time');
  }

  // 12-hour unless configured otherwise, as the embedded view shows it
  get hourCycle() {
    let hourCycle = (this.args.configuration as TimeConfiguration | undefined)
      ?.hourCycle;
    return hourCycle === 'h23' || hourCycle === 'h24' ? '24' : '12';
  }

  // An unset time is null, which TimeInput reads as empty; undefined would
  // leave it showing the last time it had
  get value() {
    return this.args.model?.value ?? null;
  }

  // A stored time with seconds shows them. While the time is empty the last
  // answer holds, so clearing a segment keeps the seconds segment. The answer
  // is a plain field, which the getter updates as it reads.
  private secondsShown = false;
  get withSeconds() {
    let value = this.args.model?.value;
    if (value) {
      this.secondsShown = /^\d{2}:\d{2}:\d{2}$/.test(value);
    }
    return this.secondsShown;
  }

  // An incomplete time reports '', which clears the stored value as a
  // cleared native time input did.
  @action
  updateTime(value: string) {
    this.args.model.value = value;
  }

  <template>
    <Field @reserveMessage={{false}} class='time-field-edit'>
      <TimeInput
        @value={{this.value}}
        @onValueChange={{this.updateTime}}
        @label={{this.label}}
        @hourCycle={{this.hourCycle}}
        @withSeconds={{this.withSeconds}}
        @disabled={{not @canEdit}}
        data-test-time-input
      />
    </Field>

    <style scoped>
      /* the app's full control size, beside the edit form's other inputs.
         TimeInput has no size knob of its own, so these set the sizes it
         reads. */
      .time-field-edit {
        --control-h: var(--boxel-form-control-height);
        --text-ui-md: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class TimeField extends FieldDef {
  static displayName = 'Time';
  static icon = ClockIcon;

  @field value = contains(StringField);

  static embedded = class Embedded extends Component<typeof this> {
    get config(): TimeConfiguration | undefined {
      return this.args.configuration as TimeConfiguration | undefined;
    }

    get presentationMode() {
      return this.config?.presentation ?? 'standard';
    }

    get displayValue() {
      const time = this.args.model?.value;
      if (!time) return 'No time set';

      try {
        const [hours, minutes] = time.split(':').map(Number);
        if (isNaN(hours) || isNaN(minutes)) return time;

        const today = nowDate();
        today.setHours(hours, minutes, 0, 0);

        const hourCycle = this.config?.hourCycle;
        const timeStyle = this.config?.timeStyle;

        return formatDateTime(today, {
          kind: 'time',
          hour12: hourCycle ? undefined : true,
          hourCycle: hourCycle,
          timeStyle: timeStyle,
          fallback: time,
        });
      } catch {
        return time;
      }
    }

    <template>
      {{#if (eq this.presentationMode 'timeSlots')}}
        <TimeSlots @model={{@model}} @config={{this.config}} />
      {{else}}
        <div class='time-embedded' data-test-time-embedded>
          <span class='time-value'>{{this.displayValue}}</span>
        </div>
      {{/if}}

      <style scoped>
        .time-embedded {
          display: flex;
          align-items: center;
        }

        .time-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const time = this.args.model?.value;
      if (!time) return 'No time';

      try {
        const [hours, minutes] = time.split(':').map(Number);
        if (isNaN(hours) || isNaN(minutes)) return time;

        const today = nowDate();
        today.setHours(hours, minutes, 0, 0);

        const hourCycle = this.args?.configuration?.hourCycle;
        const timeStyle = this.args?.configuration?.timeStyle;

        return formatDateTime(today, {
          kind: 'time',
          hour12: hourCycle ? undefined : true,
          hourCycle: hourCycle,
          timeStyle: timeStyle,
          fallback: time,
        });
      } catch {
        return time;
      }
    }

    <template>
      <span class='time-atom' data-test-time-atom>
        <ClockIcon class='time-icon' />
        <span class='time-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .time-atom {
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

        .time-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .time-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = TimeFieldEdit;
}

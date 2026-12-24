import { FieldDef, Component, field, contains } from '../card-api';
import StringField from '../string';
import { action } from '@ember/object';
import { parse } from 'date-fns';
import CalendarEventIcon from '@cardstack/boxel-icons/calendar-event';
import { nowDate } from '../helpers/clock';
import { fieldLabel } from '../helpers/field-label';
import { formatDateTime } from '@cardstack/boxel-ui/helpers';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { Input } from '@cardstack/pretui/components/input';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';

// Parsed in local time, the zone formatDateTime formats in: `new Date('2026-09-01')`
// is UTC midnight, which is still August in timezones behind UTC.
function formatMonthYear(value: string) {
  return formatDateTime(parse(value, 'yyyy-MM', nowDate()), {
    kind: 'monthYear',
    fallback: value,
  });
}

class MonthYearFieldEdit extends Component<typeof MonthYearField> {
  // The form labels the field with an element that names no control, so the
  // input gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Month-Year');
  }

  @action
  updateValue(value: string) {
    this.args.model.value = value;
  }

  <template>
    <Field @reserveMessage={{false}} class='month-year-field-edit'>
      <:default as |controlId|>
        <VisuallyHidden>
          <label for={{controlId}}>{{this.label}}</label>
        </VisuallyHidden>
        <Input
          @type='month'
          @controlId={{controlId}}
          @value={{@model.value}}
          @onInput={{this.updateValue}}
          @disabled={{not @canEdit}}
          data-test-month-year-input
        />
      </:default>
    </Field>

    <style scoped>
      /* the app's full control size, beside the edit form's other inputs */
      .month-year-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class MonthYearField extends FieldDef {
  static displayName = 'Month-Year';
  static icon = CalendarEventIcon;

  @field value = contains(StringField);

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      const value = this.args.model?.value;
      if (!value) return 'No month-year set';

      return formatMonthYear(value);
    }

    <template>
      <div class='month-year-embedded' data-test-month-year-embedded>
        <span class='month-year-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .month-year-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .month-year-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const value = this.args.model?.value;
      if (!value) return 'No month-year';

      return formatMonthYear(value);
    }

    <template>
      <span class='month-year-atom' data-test-month-year-atom>
        <CalendarEventIcon class='month-year-icon' />
        <span class='month-year-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .month-year-atom {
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

        .month-year-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .month-year-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = MonthYearFieldEdit;
}

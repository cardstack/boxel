import { FieldDef, Component, field, contains } from '../card-api';
import NumberField from '../number';
import { action } from '@ember/object';
import { fieldLabel } from '../helpers/field-label';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import CalendarDaysIcon from '@cardstack/boxel-icons/calendar-days';

// Helper function to get ordinal suffix for a number (1st, 2nd, 3rd, etc.)
function getOrdinalSuffix(value: number): string {
  const v = value % 100;
  // 11, 12, 13 always use 'th'
  if (v >= 11 && v <= 13) return value + 'th';
  // Otherwise use last digit: 1->st, 2->nd, 3->rd, else th
  const lastDigit = value % 10;
  const suffixes: Record<number, string> = { 1: 'st', 2: 'nd', 3: 'rd' };
  return value + (suffixes[lastDigit] || 'th');
}

const DAY_OPTIONS: SelectOption[] = Array.from({ length: 31 }, (_, i) => ({
  value: String(i + 1),
  label: String(i + 1),
}));

class DayFieldEdit extends Component<typeof DayField> {
  // The form labels the field with an element that names no control, so the
  // picker gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Day');
  }

  // '' rather than undefined, which would leave the Select showing its last
  // pick once the value is cleared
  get selectedDay() {
    let value = this.args.model?.value;
    return value == null ? '' : String(value);
  }

  @action
  updateValue(value: string) {
    this.args.model.value = Number(value);
  }

  <template>
    <Field @reserveMessage={{false}} class='day-field-edit'>
      <:default as |controlId|>
        <VisuallyHidden>
          <label for={{controlId}}>{{this.label}}</label>
        </VisuallyHidden>
        <Select
          @controlId={{controlId}}
          @options={{DAY_OPTIONS}}
          @value={{this.selectedDay}}
          @onValueChange={{this.updateValue}}
          @placeholder='Select day (1-31)'
          @disabled={{not @canEdit}}
          data-test-day-select
        />
      </:default>
    </Field>

    <style scoped>
      /* the app's full control size, beside the edit form's other inputs */
      .day-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class DayField extends FieldDef {
  static displayName = 'Day';
  static icon = CalendarDaysIcon;

  @field value = contains(NumberField); // Day value (1-31)

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      const value = this.args.model?.value;
      if (!value) return 'No day set';

      if (typeof value !== 'number' || value < 1 || value > 31) {
        return String(value);
      }

      return getOrdinalSuffix(value);
    }

    <template>
      <div class='day-embedded' data-test-day-embedded>
        <span class='day-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .day-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .day-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const value = this.args.model?.value;
      if (!value) return 'No day';

      if (typeof value !== 'number' || value < 1 || value > 31) {
        return String(value);
      }

      return getOrdinalSuffix(value);
    }

    <template>
      <span class='day-atom' data-test-day-atom>
        <CalendarDaysIcon class='day-icon' />
        <span class='day-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .day-atom {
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

        .day-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .day-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = DayFieldEdit;
}

import { FieldDef, Component, field, contains } from '../card-api';
import NumberField from '../number';
import { tracked } from '@glimmer/tracking';
import { action } from '@ember/object';
import { fieldLabel } from '../helpers/field-label';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import GiftIcon from '@cardstack/boxel-icons/gift';

const MONTH_OPTIONS: SelectOption[] = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
].map((name, index) => ({ value: String(index + 1), label: name }));

const DAY_OPTIONS: SelectOption[] = Array.from({ length: 31 }, (_, i) => ({
  value: String(i + 1),
  label: String(i + 1),
}));

class MonthDayFieldEdit extends Component<typeof MonthDayField> {
  @tracked month = 1;
  @tracked day = 1;

  constructor(owner: any, args: any) {
    super(owner, args);
    this.month = this.args.model?.month || 1;
    this.day = this.args.model?.day || 1;
  }

  // The form labels the field with an element that names no control, so each
  // picker gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Date');
  }

  get selectedMonth() {
    return String(this.month);
  }

  get selectedDay() {
    return String(this.day);
  }

  @action
  updateMonth(value: string) {
    this.month = Number(value) || 1;
    this.args.model.month = this.month;
  }

  @action
  updateDay(value: string) {
    this.day = Number(value) || 1;
    this.args.model.day = this.day;
  }

  <template>
    <div class='month-day-inputs'>
      <Field @reserveMessage={{false}} class='month-control'>
        <:default as |controlId|>
          <VisuallyHidden>
            <label for={{controlId}}>{{this.label}} month</label>
          </VisuallyHidden>
          <Select
            @controlId={{controlId}}
            @options={{MONTH_OPTIONS}}
            @value={{this.selectedMonth}}
            @onValueChange={{this.updateMonth}}
            @placeholder='Select month'
            @disabled={{not @canEdit}}
            data-test-month-select
          />
        </:default>
      </Field>
      <Field @reserveMessage={{false}} class='day-control'>
        <:default as |controlId|>
          <VisuallyHidden>
            <label for={{controlId}}>{{this.label}} day</label>
          </VisuallyHidden>
          <Select
            @controlId={{controlId}}
            @options={{DAY_OPTIONS}}
            @value={{this.selectedDay}}
            @onValueChange={{this.updateDay}}
            @placeholder='Day'
            @disabled={{not @canEdit}}
            data-test-day-select
          />
        </:default>
      </Field>
    </div>
    <style scoped>
      .month-day-inputs {
        display: flex;
        gap: var(--boxel-sp-xs);
      }
      /* the app's full control size, beside the edit form's other inputs */
      .month-control,
      .day-control {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      .month-control {
        flex: 1;
      }
      .day-control {
        width: 6rem;
        flex-shrink: 0;
      }
    </style>
  </template>
}

export default class MonthDayField extends FieldDef {
  static displayName = 'Month-Day';
  static icon = GiftIcon;

  @field month = contains(NumberField); // ⁶ Month component (1-12)
  @field day = contains(NumberField); // ⁷ Day component (1-31)

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      const month = this.args.model?.month;
      const day = this.args.model?.day;

      if (!month || !day) return 'No birthday set';

      try {
        const months = [
          'January',
          'February',
          'March',
          'April',
          'May',
          'June',
          'July',
          'August',
          'September',
          'October',
          'November',
          'December',
        ];
        const monthName = months[month - 1];
        return `${monthName} ${day}`;
      } catch {
        return `${month}-${day}`;
      }
    }

    <template>
      <div class='month-day-embedded' data-test-month-day-embedded>
        <span class='month-day-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .month-day-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .month-day-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const month = this.args.model?.month;
      const day = this.args.model?.day;

      if (!month || !day) return 'No date';

      try {
        const months = [
          'Jan',
          'Feb',
          'Mar',
          'Apr',
          'May',
          'Jun',
          'Jul',
          'Aug',
          'Sep',
          'Oct',
          'Nov',
          'Dec',
        ];
        const monthName = months[month - 1];
        return `${monthName} ${day}`;
      } catch {
        return `${month}-${day}`;
      }
    }

    <template>
      <span class='month-day-atom' data-test-month-day-atom>
        <GiftIcon class='month-day-icon' />
        <span class='month-day-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .month-day-atom {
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

        .month-day-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .month-day-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = MonthDayFieldEdit;
}

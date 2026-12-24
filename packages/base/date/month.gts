import { FieldDef, Component, field, contains } from '../card-api';
import NumberField from '../number';
import { action } from '@ember/object';
import { fieldLabel } from '../helpers/field-label';
import { formatDateTime } from '@cardstack/boxel-ui/helpers';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import CalendarIcon from '@cardstack/boxel-icons/calendar';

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

class MonthFieldEdit extends Component<typeof MonthField> {
  // The form labels the field with an element that names no control, so the
  // picker gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Month');
  }

  // '' rather than undefined, which would leave the Select showing its last
  // pick once the value is cleared
  get selectedMonth() {
    let value = this.args.model?.value;
    return value == null ? '' : String(value);
  }

  @action
  updateValue(value: string) {
    this.args.model.value = Number(value);
  }

  <template>
    <Field @reserveMessage={{false}} class='month-field-edit'>
      <:default as |controlId|>
        <VisuallyHidden>
          <label for={{controlId}}>{{this.label}}</label>
        </VisuallyHidden>
        <Select
          @controlId={{controlId}}
          @options={{MONTH_OPTIONS}}
          @value={{this.selectedMonth}}
          @onValueChange={{this.updateValue}}
          @placeholder='Select month'
          @disabled={{not @canEdit}}
          data-test-month-select
        />
      </:default>
    </Field>

    <style scoped>
      /* the app's full control size, beside the edit form's other inputs */
      .month-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class MonthField extends FieldDef {
  static displayName = 'Month';
  static icon = CalendarIcon;

  @field value = contains(NumberField); // Month value (1-12)

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      const value = this.args.model?.value;
      if (!value) return 'No month set';

      try {
        const monthNum = this.args.model?.value;
        if (typeof monthNum !== 'number' || monthNum < 1 || monthNum > 12)
          return value;

        const date = new Date(2025, monthNum - 1, 1);
        return formatDateTime(date, {
          kind: 'month',
          monthDisplay: 'long',
          fallback: String(value),
        });
      } catch {
        return value;
      }
    }

    <template>
      <div class='month-embedded' data-test-month-embedded>
        <span class='month-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .month-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .month-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const value = this.args.model?.value;
      if (!value) return 'No month';

      try {
        const monthNum = this.args.model?.value;
        if (typeof monthNum !== 'number' || monthNum < 1 || monthNum > 12)
          return value;

        const date = new Date(2025, monthNum - 1, 1);
        return formatDateTime(date, {
          kind: 'month',
          monthDisplay: 'short',
          fallback: String(value),
        });
      } catch {
        return value;
      }
    }

    <template>
      <span class='month-atom' data-test-month-atom>
        <CalendarIcon class='month-icon' />
        <span class='month-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .month-atom {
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

        .month-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .month-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = MonthFieldEdit;
}

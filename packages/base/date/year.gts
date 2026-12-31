import { FieldDef, Component, field, contains } from '../card-api';
import NumberField from '../number';
import { action } from '@ember/object';
import CalendarEventIcon from '@cardstack/boxel-icons/calendar-event';
import { fieldLabel } from '../helpers/field-label';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';

const YEAR_OPTIONS: SelectOption[] = Array.from(
  { length: 20 },
  (_, i) => 2015 + i,
)
  .reverse()
  .map((year) => ({ value: String(year), label: String(year) }));

class YearFieldEdit extends Component<typeof YearField> {
  // The form labels the field with an element that names no control, so the
  // picker gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Year');
  }

  // A stored year outside the listed years is still offered, so it shows.
  get yearOptions(): SelectOption[] {
    let year = this.selectedYear;
    if (!year || YEAR_OPTIONS.some((option) => option.value === year)) {
      return YEAR_OPTIONS;
    }
    return [{ value: year, label: year }, ...YEAR_OPTIONS];
  }

  // '' rather than undefined, which would leave the Select showing its last
  // pick once the value is cleared
  get selectedYear() {
    let value = this.args.model?.value;
    return value == null ? '' : String(value);
  }

  @action
  updateValue(value: string) {
    this.args.model.value = Number(value);
  }

  <template>
    <Field @reserveMessage={{false}} class='year-field-edit'>
      <:default as |controlId|>
        <VisuallyHidden>
          <label for={{controlId}}>{{this.label}}</label>
        </VisuallyHidden>
        <Select
          @controlId={{controlId}}
          @options={{this.yearOptions}}
          @value={{this.selectedYear}}
          @onValueChange={{this.updateValue}}
          @placeholder='Select year'
          @disabled={{not @canEdit}}
          data-test-year-select
        />
      </:default>
    </Field>

    <style scoped>
      /* the app's full control size, beside the edit form's other inputs */
      .year-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class YearField extends FieldDef {
  static displayName = 'Year';
  static icon = CalendarEventIcon;

  @field value = contains(NumberField);

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      return this.args.model?.value || 'No year set';
    }

    <template>
      <div class='year-embedded' data-test-year-embedded>
        <span class='year-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .year-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .year-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      return this.args.model?.value || 'No year';
    }

    <template>
      <span class='year-atom' data-test-year-atom>
        <CalendarEventIcon class='year-icon' />
        <span class='year-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .year-atom {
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

        .year-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .year-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = YearFieldEdit;
}

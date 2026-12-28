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
import CalendarStatsIcon from '@cardstack/boxel-icons/calendar-stats';
import { nowDate } from '../helpers/clock';

const QUARTER_OPTIONS: SelectOption[] = [
  { value: '1', label: 'Q1 (Jan-Mar)' },
  { value: '2', label: 'Q2 (Apr-Jun)' },
  { value: '3', label: 'Q3 (Jul-Sep)' },
  { value: '4', label: 'Q4 (Oct-Dec)' },
];

class QuarterFieldEdit extends Component<typeof QuarterField> {
  @tracked quarter = 1;
  @tracked year = 2024;
  private openedYear = this.args.model?.year;

  constructor(owner: any, args: any) {
    super(owner, args);
    this.quarter = this.args.model?.quarter || 1;
    this.year = this.args.model?.year || nowDate().getFullYear();
  }

  // The form labels the field with an element that names no control, so each
  // picker gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Quarter');
  }

  get selectedQuarter() {
    return String(this.quarter);
  }

  get selectedYear() {
    return String(this.year);
  }

  // The year the editor opened with and the current one are always offered, so
  // a year outside the list shows and can be picked again.
  get yearOptions(): SelectOption[] {
    const currentYear = nowDate().getFullYear();
    let years = Array.from({ length: 10 }, (_, i) => currentYear - 4 + i);
    for (let year of [this.openedYear, this.year]) {
      if (year && !years.includes(year)) {
        years.push(year);
      }
    }
    years.sort((a, b) => a - b);
    return years.map((year) => ({ value: String(year), label: String(year) }));
  }

  @action
  updateQuarter(value: string) {
    this.quarter = Number(value) || 1;
    this.args.model.quarter = this.quarter;
  }

  @action
  updateYear(value: string) {
    this.year = Number(value) || nowDate().getFullYear();
    this.args.model.year = this.year;
  }

  <template>
    <div class='quarter-inputs'>
      <Field @reserveMessage={{false}} class='quarter-control'>
        <:default as |controlId|>
          <VisuallyHidden>
            <label for={{controlId}}>{{this.label}} quarter</label>
          </VisuallyHidden>
          <Select
            @controlId={{controlId}}
            @options={{QUARTER_OPTIONS}}
            @value={{this.selectedQuarter}}
            @onValueChange={{this.updateQuarter}}
            @placeholder='Select quarter'
            @disabled={{not @canEdit}}
            data-test-quarter-select
          />
        </:default>
      </Field>
      <Field @reserveMessage={{false}} class='quarter-control'>
        <:default as |controlId|>
          <VisuallyHidden>
            <label for={{controlId}}>{{this.label}} year</label>
          </VisuallyHidden>
          <Select
            @controlId={{controlId}}
            @options={{this.yearOptions}}
            @value={{this.selectedYear}}
            @onValueChange={{this.updateYear}}
            @placeholder='Select year'
            @disabled={{not @canEdit}}
            data-test-quarter-year-select
          />
        </:default>
      </Field>
    </div>

    <style scoped>
      .quarter-inputs {
        display: flex;
        gap: var(--boxel-sp-xs);
      }
      /* the app's full control size, beside the edit form's other inputs */
      .quarter-control {
        flex: 1;
        min-width: 6rem;
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class QuarterField extends FieldDef {
  static displayName = 'Quarter';
  static icon = CalendarStatsIcon;

  @field quarter = contains(NumberField);
  @field year = contains(NumberField);

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      const quarter = this.args.model?.quarter;
      const year = this.args.model?.year;

      if (!quarter || !year) return 'No quarter set';

      return `Q${quarter} ${year}`;
    }

    <template>
      <div class='quarter-embedded' data-test-quarter-embedded>
        <span class='quarter-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .quarter-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .quarter-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const quarter = this.args.model?.quarter;
      const year = this.args.model?.year;

      if (!quarter || !year) return 'No quarter';

      return `Q${quarter} ${year}`;
    }

    <template>
      <span class='quarter-atom' data-test-quarter-atom>
        <CalendarStatsIcon class='quarter-icon' />
        <span class='quarter-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .quarter-atom {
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

        .quarter-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .quarter-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = QuarterFieldEdit;
}

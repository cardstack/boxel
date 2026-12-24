import { FieldDef, Component, field, contains } from '../card-api';
import StringField from '../string';
import NumberField from '../number';
import { action } from '@ember/object';
import { on } from '@ember/modifier';
import ClockIcon from '@cardstack/boxel-icons/clock';
import { fieldLabel } from '../helpers/field-label';
import { not } from '@cardstack/pretui/helpers';
import { Field } from '@cardstack/pretui/components/field';
import { NumberInput } from '@cardstack/pretui/components/number-input';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import { ignoredByPasswordManagers } from '../components/password-managers';

const UNIT_OPTIONS: SelectOption[] = [
  { value: 'minutes', label: 'Minutes' },
  { value: 'hours', label: 'Hours' },
  { value: 'days', label: 'Days' },
  { value: 'weeks', label: 'Weeks' },
  { value: 'months', label: 'Months' },
];

class RelativeTimeFieldEdit extends Component<typeof RelativeTimeField> {
  // The form labels the field with an element that names no control, so each
  // control gets a hidden label in the words the form shows.
  get label() {
    return fieldLabel(this.args.fieldName, 'Relative Time');
  }

  // A field with no unit yet shows hours, the unit it reads as.
  get selectedUnit() {
    let unit = this.args.model?.unit;
    return UNIT_OPTIONS.some((opt) => opt.value === unit) ? unit : 'hours';
  }

  // A number input reports text it can't parse yet, such as `-`, as empty, the
  // same as a cleared one. Storing that would wipe the entry, so its validity
  // is read in the capture phase, before NumberInput reports the value, and
  // such an entry isn't stored.
  private badInput = false;

  @action
  noteValidity(event: Event) {
    this.badInput =
      (event.target as HTMLInputElement).validity?.badInput ?? false;
  }

  @action
  updateAmount(value: number | null) {
    if (value == null && this.badInput) {
      return;
    }
    this.args.model.amount = value ?? undefined;
  }

  @action
  updateUnit(value: string) {
    this.args.model.unit = value;
  }

  <template>
    <div class='relative-time-inputs'>
      <Field
        @reserveMessage={{false}}
        class='amount-field'
        {{on 'input' this.noteValidity capture=true}}
      >
        <:default as |controlId|>
          <VisuallyHidden>
            <label for={{controlId}}>{{this.label}} amount</label>
          </VisuallyHidden>
          <NumberInput
            @controlId={{controlId}}
            @value={{@model.amount}}
            @onInput={{this.updateAmount}}
            @disabled={{not @canEdit}}
            {{ignoredByPasswordManagers}}
            data-test-relative-amount
          />
        </:default>
      </Field>
      <Field @reserveMessage={{false}} class='unit-field'>
        <:default as |controlId|>
          <VisuallyHidden>
            <label for={{controlId}}>{{this.label}} unit</label>
          </VisuallyHidden>
          <Select
            @controlId={{controlId}}
            @options={{UNIT_OPTIONS}}
            @value={{this.selectedUnit}}
            @onValueChange={{this.updateUnit}}
            @placeholder='Select unit'
            @disabled={{not @canEdit}}
            data-test-relative-unit
          />
        </:default>
      </Field>
    </div>

    <style scoped>
      .relative-time-inputs {
        display: flex;
        gap: var(--boxel-sp-xs);
        align-items: flex-start;
      }
      /* the app's full control size, beside the edit form's other inputs */
      .amount-field,
      .unit-field {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      .amount-field {
        width: 6rem;
        flex-shrink: 0;
      }
      .unit-field {
        flex: 1;
      }
    </style>
  </template>
}

export default class RelativeTimeField extends FieldDef {
  static displayName = 'Relative Time';
  static icon = ClockIcon;

  @field amount = contains(NumberField);
  @field unit = contains(StringField);

  static embedded = class Embedded extends Component<typeof this> {
    get displayValue() {
      const amount = this.args.model?.amount;
      const unit = this.args.model?.unit;

      if (amount == null || !unit) return 'No offset set';

      return `In ${amount} ${unit}`;
    }

    <template>
      <div class='relative-time-embedded' data-test-relative-time-embedded>
        <span class='relative-time-value'>{{this.displayValue}}</span>
      </div>

      <style scoped>
        .relative-time-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .relative-time-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const amount = this.args.model?.amount;
      const unit = this.args.model?.unit;

      if (amount == null || !unit) return 'No offset';

      const unitMap: Record<string, string> = {
        minutes: 'min',
        hours: 'hrs',
        days: 'd',
        weeks: 'w',
        months: 'mo',
      };

      const abbrev = unitMap[unit] || unit;
      return `+${amount}${abbrev}`;
    }

    <template>
      <span class='relative-time-atom' data-test-relative-time-atom>
        <ClockIcon class='relative-time-icon' />
        <span class='relative-time-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .relative-time-atom {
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

        .relative-time-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .relative-time-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static edit = RelativeTimeFieldEdit;
}

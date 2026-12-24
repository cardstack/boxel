import DateField from './date';
import { FieldDef, contains, field, Component } from './card-api';
import { format, isValid, parse } from 'date-fns';
import { fieldLabel } from './helpers/field-label';
import { DateSerializer } from '@cardstack/runtime-common';
import { Button } from '@cardstack/pretui/components/button';
import { Calendar } from '@cardstack/pretui/components/calendar';
import { Field } from '@cardstack/pretui/components/field';
import { Popover } from '@cardstack/pretui/components/popover';
import StringField from './string';
import { action } from '@ember/object';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
import CalendarIcon from '@cardstack/boxel-icons/calendar';
import CalendarStatsIcon from '@cardstack/boxel-icons/calendar-stats';
import { formatDateTime } from '@cardstack/boxel-ui/helpers';
import { eq, not } from '@cardstack/pretui/helpers';
import { formatDateRangeForMarkdown } from './markdown-helpers';
import { BusinessDays } from './components/business-days';
import { nowDate } from './helpers/clock';

interface DateRangeFieldConfiguration {
  minDate?: 'today' | Date;
  maxDate?: 'today' | Date;
  presentation?: 'standard' | 'businessDays';
}

function resolveConfiguredDate(
  value: 'today' | Date | undefined,
): Date | undefined {
  if (!value) return undefined;
  if (value === 'today') {
    let today = nowDate();
    today.setHours(0, 0, 0, 0);
    return today;
  }
  return value;
}

const Format = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

interface DateRange {
  start: Date | null | undefined;
  end: Date | null | undefined;
}

const { dateFormat } = DateSerializer;

// Pret UI's calendar speaks ISO yyyy-mm-dd days; the field stores dates.
function toIso(date: Date | null | undefined): string | null {
  return date ? format(date, dateFormat) : null;
}

function fromIso(iso: string | null | undefined): Date | null {
  if (!iso) {
    return null;
  }
  let parsed = parse(iso, dateFormat, nowDate());
  return isValid(parsed) ? parsed : null;
}

class Edit extends Component<typeof DateRangeField> {
  // The range being picked, written to the field only on Save.
  @tracked range: DateRange = {
    start: this.args.model.start,
    end: this.args.model.end,
  };

  get formatted() {
    return getFormattedDate(this.range);
  }

  get label() {
    return fieldLabel(this.args.fieldName, 'Date Range');
  }

  get config(): DateRangeFieldConfiguration | undefined {
    return this.args.configuration as DateRangeFieldConfiguration | undefined;
  }

  get minDate(): string | undefined {
    return toIso(resolveConfiguredDate(this.config?.minDate)) ?? undefined;
  }

  get maxDate(): string | undefined {
    return toIso(resolveConfiguredDate(this.config?.maxDate)) ?? undefined;
  }

  get isoRange() {
    return { start: toIso(this.range.start), end: toIso(this.range.end) };
  }

  @action onRangeChange(next: { start: string | null; end: string | null }) {
    this.range = { start: fromIso(next.start), end: fromIso(next.end) };
  }

  write() {
    if (this.range.start) {
      this.args.model.start = this.range.start;
    }
    if (this.range.end) {
      this.args.model.end = this.range.end;
    }
  }

  @action save(close: () => void) {
    this.write();
    close();
  }

  // Closing without saving drops the range being picked.
  @action onOpenChange(open: boolean) {
    if (!open) {
      this.range = {
        start: this.args.model.start,
        end: this.args.model.end,
      };
    }
  }

  // Reset empties the field, for a range that shouldn't be set at all.
  @action reset() {
    this.range = {
      start: null,
      end: null,
    };
    this.args.model.start = undefined;
    this.args.model.end = undefined;
  }

  <template>
    <Field @reserveMessage={{false}} class='date-range-edit'>
      <Popover
        @label='Choose {{this.label}}'
        @onOpenChange={{this.onOpenChange}}
      >
        <:trigger as |open toggle|>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @size='l'
            class='range-trigger'
            @disabled={{not @canEdit}}
            aria-haspopup='dialog'
            aria-expanded={{if open 'true' 'false'}}
            aria-label='{{this.label}}: {{this.formatted}}'
            {{on 'click' toggle}}
            data-test-date-range-trigger
          >
            <CalendarIcon
              width='16'
              height='16'
              class='trigger-icon'
              aria-hidden='true'
            />
            {{this.formatted}}
          </Button>
        </:trigger>
        <:default as |close|>
          <div class='range-content'>
            <Calendar
              @mode='range'
              @months={{2}}
              @range={{this.isoRange}}
              @minDate={{this.minDate}}
              @maxDate={{this.maxDate}}
              @onRangeChange={{this.onRangeChange}}
              data-test-date-range-calendar
            />
            <div class='range-actions'>
              <Button
                @tone='neutral'
                @appearance='outlined'
                {{on 'click' this.reset}}
                data-test-date-range-reset
              >Reset</Button>
              <Button
                @tone='primary'
                @appearance='accent'
                {{on 'click' (fn this.save close)}}
                data-test-date-range-save
              >Save</Button>
            </div>
          </div>
        </:default>
      </Popover>
    </Field>
    <style scoped>
      /* two one-month panels side by side, through Popover's own knobs:
         the panels, the gap between them and the popover's padding, at the
         fixed sizes Calendar and Popover draw them. The width tracks the
         viewport because the popover floats above the page. */
      .date-range-edit {
        --pretui-popover-width: calc(27.75rem + 0.875rem + 2 * 0.6875rem);
        --pretui-popover-max-width: calc(100vw - 1rem);
        --pretui-popover-min-width: 0;
      }
      /* the app's full control size, beside the edit form's other inputs */
      .range-trigger {
        --pretui-button-h: var(--boxel-form-control-height);
        --pretui-size-l: var(--boxel-font-size-sm);
      }
      .trigger-icon {
        flex-shrink: 0;
      }
      .range-content {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-sm);
      }
      .range-actions {
        display: flex;
        justify-content: flex-end;
        gap: var(--boxel-sp-sm);
      }
    </style>
  </template>
}

export default class DateRangeField extends FieldDef {
  static displayName = 'Date Range';
  static icon = CalendarIcon;
  @field start = contains(DateField);
  @field end = contains(DateField);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: DateRangeField) {
      return 'Date Range';
    },
  });

  static edit = Edit;
  static atom = class Atom extends Component<typeof this> {
    get displayValue() {
      const start = this.args.model?.start;
      const end = this.args.model?.end;

      if (!start && !end) return 'No date range set';

      try {
        const formatDate = (dateValue: string | Date) => {
          const date =
            typeof dateValue === 'string' ? new Date(dateValue) : dateValue;
          return formatDateTime(date, {
            preset: 'short',
            fallback: String(dateValue),
          });
        };

        if (!start) return `Until ${formatDate(end!)}`;
        if (!end) return `From ${formatDate(start)}`;

        return `${formatDate(start)} - ${formatDate(end)}`;
      } catch {
        return `${start} - ${end}`;
      }
    }

    <template>
      <span class='date-range-atom' data-test-date-range-atom>
        <CalendarStatsIcon class='range-icon' />
        <span class='range-value'>{{this.displayValue}}</span>
      </span>

      <style scoped>
        .date-range-atom {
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

        .range-icon {
          width: 0.875rem;
          height: 0.875rem;
          flex-shrink: 0;
        }

        .range-value {
          white-space: nowrap;
        }
      </style>
    </template>
  };

  static embedded = class Embedded extends Component<typeof this> {
    get config(): DateRangeFieldConfiguration | undefined {
      return this.args.configuration as DateRangeFieldConfiguration | undefined;
    }

    get presentationMode() {
      return this.config?.presentation ?? 'standard';
    }

    get displayValue() {
      const start = this.args.model?.start;
      const end = this.args.model?.end;

      if (!start && !end) return 'No date range set';

      try {
        const format = (value: Date) =>
          formatDateTime(value, {
            preset: 'long',
            fallback: 'Invalid date',
          });

        if (!start) return `Until ${format(end!)}`;
        if (!end) return `From ${format(start)}`;

        return `${format(start)} → ${format(end)}`;
      } catch {
        return 'Invalid date range';
      }
    }

    <template>
      {{#if (eq this.presentationMode 'businessDays')}}
        <BusinessDays @model={{@model}} @config={{this.config}} />
      {{else}}
        <div class='date-range-embedded' data-test-date-range-embedded>
          <span class='range-value'>{{this.displayValue}}</span>
        </div>
      {{/if}}

      <style scoped>
        .date-range-embedded {
          display: flex;
          align-items: center;
          padding: 0.5rem;
          font-size: 0.875rem;
          color: var(--foreground, #1a1a1a);
        }

        .range-value {
          font-weight: 500;
        }
      </style>
    </template>
  };

  // CS-10786: consistent markdown-escaped range output. Uses the shared
  // helper so formatting matches DateField/DateTimeField.
  static markdown = class Markdown extends Component<typeof this> {
    get formatted() {
      return formatDateRangeForMarkdown(
        this.args.model.start,
        this.args.model.end,
      );
    }
    <template>{{this.formatted}}</template>
  };
}

interface DateRangeConfig {
  noDateMsg: string;
}

function getFormattedDate(
  range: DateRange,
  config: Partial<DateRangeConfig> = {},
): string {
  const defaults = {
    noDateMsg: '[Select a date]',
  };
  const finalConfig = { ...defaults, ...config };

  if (!range.start && !range.end) {
    return finalConfig.noDateMsg;
  }
  let start = range.start ? Format.format(range.start) : '[Select start date]';
  let end = range.end ? Format.format(range.end) : '[Select end date]';
  return `${start} - ${end}`;
}

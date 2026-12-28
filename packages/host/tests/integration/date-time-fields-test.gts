import {
  blur,
  click,
  fillIn,
  focus,
  settled,
  triggerKeyEvent,
} from '@ember/test-helpers';

import { CardDef, Component, contains, field } from '@cardstack/base/card-api';
import DateField from '@cardstack/base/date';
import DayField from '@cardstack/base/date/day';
import MonthField from '@cardstack/base/date/month';
import MonthDayField from '@cardstack/base/date/month-day';
import MonthYearField from '@cardstack/base/date/month-year';
import QuarterField from '@cardstack/base/date/quarter';
import WeekField from '@cardstack/base/date/week';
import YearField from '@cardstack/base/date/year';
import DateTimeField from '@cardstack/base/datetime';
import DatetimeStampField from '@cardstack/base/datetime-stamp';
import TimeField from '@cardstack/base/time';
import DurationField from '@cardstack/base/time/duration';
import RelativeTimeField from '@cardstack/base/time/relative-time';
import { module, test } from 'qunit';

import { PermissionsContextName } from '@cardstack/runtime-common';

import { provideConsumeContext } from '../helpers';

import {
  setupBaseRealm,
  DateRangeField,
  TimeRangeField,
} from '../helpers/base-realm';
import {
  renderField,
  renderConfiguredField,
  buildField,
  getLoader,
} from '../helpers/field-test-helpers';
import { renderCard } from '../helpers/render-component';
import { setupRenderingTest } from '../helpers/setup';
import { TEST_CLOCK_INSTANT } from '../helpers/test-clock';

function openOptions() {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "[role='listbox'] [data-test-pretui-select-option]",
    ),
  );
}

module('Integration | date-time fields', function (hooks) {
  setupRenderingTest(hooks);
  setupBaseRealm(hooks);

  test('core date & time fields render their embedded views', async function (assert) {
    await renderField(DateField, '2024-05-01');
    assert.dom('[data-test-date-embedded]').exists();
    assert
      .dom('[data-test-date-embedded]')
      .doesNotContainText('No date set', 'date value is displayed');

    await renderField(TimeField, buildField(TimeField, { value: '14:00' }));
    assert
      .dom('[data-test-time-embedded]')
      .hasTextContaining('2:00 PM', 'time value is formatted to 12-hour clock');

    await renderField(DateTimeField, '2024-05-01T14:30:00');
    assert.dom('[data-test-datetime-embedded]').exists();
    assert
      .dom('[data-test-datetime-embedded]')
      .doesNotContainText('No date/time set', 'datetime value is displayed');
  });

  test('range, duration, and relative fields show formatted summaries', async function (assert) {
    await renderField(
      DateRangeField,
      buildField(DateRangeField, {
        start: '2024-05-01',
        end: '2024-05-10',
      }),
    );
    assert
      .dom('[data-test-date-range-embedded]')
      .hasText('May 1, 2024 → May 10, 2024');

    await renderField(
      TimeRangeField,
      buildField(TimeRangeField, {
        start: buildField(TimeField, { value: '09:00' }),
        end: buildField(TimeField, { value: '17:00' }),
      }),
    );
    assert.dom('[data-test-time-range-embedded]').hasText('09:00 → 17:00');

    await renderField(
      DurationField,
      buildField(DurationField, {
        hours: 1,
        minutes: 30,
        seconds: 0,
      }),
    );
    assert
      .dom('[data-test-duration-embedded]')
      .hasText('1h 30m', 'duration renders in compact notation');

    await renderField(
      RelativeTimeField,
      buildField(RelativeTimeField, { amount: 3, unit: 'hours' }),
    );
    assert.dom('[data-test-relative-time-embedded]').hasText('In 3 hours');
  });

  test('partial calendar fields render friendly labels', async function (assert) {
    await renderField(
      MonthDayField,
      buildField(MonthDayField, { month: '05', day: '15' }),
    );
    assert
      .dom('[data-test-month-day-embedded]')
      .hasText('May 15', 'month/day is spelled out');

    await renderField(YearField, buildField(YearField, { value: 2025 }));
    assert.dom('[data-test-year-embedded]').hasText('2025');

    await renderField(MonthField, buildField(MonthField, { value: 5 }));
    assert.dom('[data-test-month-embedded]').hasText('May');

    await renderField(
      MonthYearField,
      buildField(MonthYearField, { value: '2025-05' }),
    );
    assert.dom('[data-test-month-year-embedded]').hasText('May 2025');

    await renderField(WeekField, buildField(WeekField, { value: '2025-W20' }));
    assert.dom('[data-test-week-embedded]').hasText('week 20, 2025');

    await renderField(
      QuarterField,
      buildField(QuarterField, { quarter: 2, year: 2025 }),
    );
    assert.dom('[data-test-quarter-embedded]').hasText('Q2 2025');
  });

  test('presentation modes render their specialized components', async function (assert) {
    // DateTimeField presentations
    await renderConfiguredField(DateTimeField, '2025-01-01T00:00:00Z', {
      presentation: 'countdown',
      countdownOptions: { label: 'Launch', showControls: true },
    });
    assert.dom('[data-test-countdown]').exists();

    await renderConfiguredField(DateTimeField, '2024-01-01T00:00:00Z', {
      presentation: 'timeAgo',
      timeAgoOptions: { eventLabel: 'Last Activity', updateInterval: 60000 },
    });
    assert.dom('[data-test-relative-time]').exists();

    await renderConfiguredField(DateTimeField, '2024-06-01T10:00:00Z', {
      presentation: 'timeline',
      timelineOptions: { eventName: 'Order Placed', status: 'complete' },
    });
    assert.dom('[data-test-timeline-event]').exists();

    await renderConfiguredField(DateTimeField, '2025-06-01T10:00:00Z', {
      presentation: 'expirationWarning',
      expirationOptions: { itemName: 'API Token' },
    });
    assert.dom('[data-test-expiration-warning]').exists();

    // DateField presentation: age
    await renderConfiguredField(DateField, '1990-05-01', {
      presentation: 'age',
      ageOptions: { showNextBirthday: true },
    });
    assert.dom('[data-test-age-calculator]').exists();

    // DateRangeField presentation: businessDays (needs instance)
    await renderConfiguredField(
      DateRangeField,
      buildField(DateRangeField, {
        start: '2024-05-01',
        end: '2024-05-10',
      }),
      { presentation: 'businessDays' },
    );
    assert.dom('[data-test-business-days]').exists();

    // TimeField presentation: timeSlots (needs instance)
    await renderConfiguredField(
      TimeField,
      buildField(TimeField, {
        value: '09:00',
      }),
      {
        presentation: 'timeSlots',
        timeSlotsOptions: { availableSlots: ['09:00', '10:00'] },
      },
    );
    assert.dom('[data-test-time-slots]').exists();
  });

  test('missing values render placeholders in embedded and atom modes', async function (assert) {
    await renderField(DateField, undefined);
    assert.dom('[data-test-date-embedded]').hasText('No date set');

    await renderField(DateField, undefined, 'atom');
    assert.dom('[data-test-date-atom]').hasTextContaining('No date');

    await renderField(TimeField, buildField(TimeField, {}));
    assert.dom('[data-test-time-embedded]').hasText('No time set');

    await renderField(TimeField, buildField(TimeField, {}), 'atom');
    assert.dom('[data-test-time-atom]').hasTextContaining('No time');

    await renderField(DateTimeField, undefined);
    assert
      .dom('[data-test-datetime-embedded]')
      .hasTextContaining('No date/time set');

    await renderField(DateTimeField, undefined, 'atom');
    assert.dom('[data-test-datetime-atom]').hasTextContaining('No date/time');
  });

  test('datetime supports custom format and invalid fallback', async function (assert) {
    await renderConfiguredField(DateTimeField, '2024-05-01T14:30:00', {
      presentation: 'standard',
      format: 'YYYY-MM-DD HH:mm',
    });
    assert
      .dom('[data-test-datetime-embedded]')
      .hasTextContaining('2024-05-01 14:30');

    await renderConfiguredField(DateTimeField, 'not-a-date', {
      presentation: 'standard',
    });
    assert.dom('[data-test-datetime-embedded]').hasTextContaining('Invalid');
  });

  test('date field supports preset and custom format', async function (assert) {
    await renderConfiguredField(DateField, '2024-05-01', {
      presentation: 'standard',
      format: 'YYYY/MM/DD',
    });
    assert.dom('[data-test-date-embedded]').hasText('2024/05/01');

    await renderConfiguredField(DateField, '2024-05-01', {
      presentation: 'standard',
      preset: 'short',
    });
    assert.dom('[data-test-date-embedded]').hasText('5/1/24');
  });

  test('time formatting respects hourCycle/timeStyle options', async function (assert) {
    await renderConfiguredField(
      TimeField,
      buildField(TimeField, { value: '14:00' }),
      {
        presentation: 'standard',
        hourCycle: 'h24',
        timeStyle: 'short',
      },
    );
    assert.dom('[data-test-time-embedded]').hasTextContaining('14');
    assert.dom('[data-test-time-embedded]').doesNotContainText('PM');
  });

  test('open-ended ranges render friendly phrases (date/time ranges)', async function (assert) {
    await renderField(
      DateRangeField,
      buildField(DateRangeField, { start: '2024-05-01' }),
    );
    assert.dom('[data-test-date-range-embedded]').hasText('From May 1, 2024');

    await renderField(
      DateRangeField,
      buildField(DateRangeField, { end: '2024-05-10' }),
    );
    assert.dom('[data-test-date-range-embedded]').hasText('Until May 10, 2024');

    await renderField(DateRangeField, buildField(DateRangeField, {}));
    assert.dom('[data-test-date-range-embedded]').hasText('No date range set');

    await renderField(
      TimeRangeField,
      buildField(TimeRangeField, {
        start: buildField(TimeField, { value: '09:00' }),
      }),
    );
    assert.dom('[data-test-time-range-embedded]').hasText('From 09:00');

    await renderField(
      TimeRangeField,
      buildField(TimeRangeField, {
        end: buildField(TimeField, { value: '17:00' }),
      }),
    );
    assert.dom('[data-test-time-range-embedded]').hasText('Until 17:00');

    await renderField(TimeRangeField, buildField(TimeRangeField, {}));
    assert.dom('[data-test-time-range-embedded]').hasText('No time range set');
  });

  test('atom mode renders compact badges', async function (assert) {
    await renderField(
      DateRangeField,
      buildField(DateRangeField, {
        start: '2024-05-01',
        end: '2024-05-10',
      }),
      'atom',
    );
    assert
      .dom('[data-test-date-range-atom]')
      .hasTextContaining('5/1/24 - 5/10/24');

    await renderField(
      DurationField,
      buildField(DurationField, {
        hours: 1,
        minutes: 5,
        seconds: 0,
      }),
      'atom',
    );
    assert.dom('[data-test-duration-atom]').hasText('1h 5m');

    await renderField(
      MonthYearField,
      buildField(MonthYearField, {
        value: '2025-05',
      }),
      'atom',
    );
    assert.dom('[data-test-month-year-atom]').hasTextContaining('May 2025');

    await renderField(WeekField, buildField(WeekField, {}), 'atom');
    assert.dom('[data-test-week-atom]').hasTextContaining('No week');

    await renderField(MonthField, buildField(MonthField, {}), 'atom');
    assert.dom('[data-test-month-atom]').hasTextContaining('No month');

    await renderField(YearField, buildField(YearField, {}), 'atom');
    assert.dom('[data-test-year-atom]').hasTextContaining('No year');

    await renderField(MonthDayField, buildField(MonthDayField, {}), 'atom');
    assert.dom('[data-test-month-day-atom]').hasTextContaining('No date');
  });

  test('edit mode interactions: time range duration and duration validation', async function (assert) {
    await renderField(
      TimeRangeField,
      buildField(TimeRangeField, {
        start: buildField(TimeField, { value: '09:00' }),
        end: buildField(TimeField, { value: '10:00' }),
      }),
      'edit',
    );
    assert.dom('[data-test-time-input]').exists({ count: 2 });
    assert
      .dom('[data-test-field-container]')
      .hasTextContaining('Duration: 1 hours');

    await renderField(
      DurationField,
      buildField(DurationField, { hours: 1, minutes: 30, seconds: 0 }),
      'edit',
    );
    assert.dom('[data-test-field-container]').hasTextContaining('Hours');
    assert.dom('[data-test-field-container]').hasTextContaining('Minutes');
    assert.dom('[data-test-field-container]').hasTextContaining('Seconds');
  });

  test('edit mode interactions: time controls show a value cleared from outside the form', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Schedule extends CardDef {
      @field startsAt = contains(TimeField);
      @field appointment = contains(DateTimeField);
    }
    let card = new Schedule({
      startsAt: new TimeField({ value: '09:30' }),
      appointment: new Date(2024, 11, 1, 13, 0),
    });
    await renderCard(getLoader(), card, 'edit');
    const segments = (selector: string) =>
      Array.from(
        document.querySelectorAll(`${selector} [data-segment]`),
        (segment) => segment.textContent?.trim(),
      );
    assert.deepEqual(segments('[data-test-time-input]'), ['09', '30', 'AM']);

    card.startsAt = new TimeField();
    await settled();
    assert.deepEqual(
      segments('[data-test-time-input]'),
      ['––', '––', '––'],
      'an unset time shows empty',
    );

    card.startsAt = new TimeField({ value: '09:30' });
    await settled();
    await triggerKeyEvent(
      '[data-test-time-input] [data-segment="hour"]',
      'keydown',
      'Backspace',
    );
    assert.deepEqual(segments('[data-test-time-input]'), ['––', '30', 'AM']);
    card.startsAt = new TimeField({ value: '10:00' });
    await settled();
    assert.deepEqual(segments('[data-test-time-input]'), ['10', '00', 'AM']);
    card.startsAt = new TimeField();
    await settled();
    assert.deepEqual(
      segments('[data-test-time-input]'),
      ['––', '––', '––'],
      'a clear after an outside value drops the earlier half-typed time',
    );

    const hour = '[data-test-datetime-field-time] [data-segment="hour"]';
    (document.querySelector(hour) as HTMLElement).focus();
    await triggerKeyEvent(hour, 'keydown', '3');
    assert.deepEqual(segments('[data-test-datetime-field-time]'), [
      '03',
      '00',
      'PM',
    ]);
    assert.ok(
      document.activeElement?.closest('[data-test-datetime-field-time]'),
      'focus stays in the time control while the form stores the time',
    );

    await triggerKeyEvent(hour, 'keydown', 'Backspace');
    assert.deepEqual(segments('[data-test-datetime-field-time]'), [
      '––',
      '00',
      'PM',
    ]);
    card.appointment = new Date(2024, 11, 2, 17, 0);
    await settled();
    assert.deepEqual(segments('[data-test-datetime-field-time]'), [
      '05',
      '00',
      'PM',
    ]);
    card.appointment = null as unknown as Date;
    await settled();
    assert.deepEqual(
      segments('[data-test-datetime-field-time]'),
      ['––', '––', '––'],
      'a clear after an outside value drops the earlier half-typed time',
    );
  });

  test('edit mode interactions: a datetime time cleared and left shows the stored time again', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Schedule extends CardDef {
      @field appointment = contains(DateTimeField);
    }
    let card = new Schedule({
      appointment: new Date(2024, 11, 1, 13, 30),
    });
    await renderCard(getLoader(), card, 'edit');
    const segments = () =>
      Array.from(
        document.querySelectorAll(
          '[data-test-datetime-field-time] [data-segment]',
        ),
        (segment) => segment.textContent?.trim(),
      );
    for (let part of ['hour', 'minute', 'dayPeriod']) {
      let selector = `[data-test-datetime-field-time] [data-segment="${part}"]`;
      await focus(selector);
      await triggerKeyEvent(selector, 'keydown', 'Backspace');
    }
    assert.deepEqual(
      segments(),
      ['––', '––', '––'],
      'the cleared time shows while it is being retyped',
    );

    await click(
      '[data-test-datetime-field-time] [data-test-pretui-time-literal]',
    );
    assert.deepEqual(
      segments(),
      ['––', '––', '––'],
      'a press between the digits is still retyping',
    );

    await blur('[data-test-datetime-field-time] [data-segment="hour"]');
    assert.strictEqual(card.appointment.getHours(), 13);
    assert.strictEqual(card.appointment.getMinutes(), 30);
    assert.deepEqual(
      segments(),
      ['01', '30', 'PM'],
      'leaving the control shows the time that is stored',
    );

    await focus('[data-test-datetime-field-time] [data-segment="hour"]');
    await triggerKeyEvent(
      '[data-test-datetime-field-time] [data-segment="hour"]',
      'keydown',
      'Backspace',
    );
    assert.strictEqual(segments()[0], '––', 'the hour is being retyped');
    await focus('[data-test-datetime-field-editor]');
    assert.deepEqual(
      segments(),
      ['01', '30', 'PM'],
      'moving to the date shows the stored time too',
    );
  });

  test('edit mode interactions: a time set from outside the form shows seconds only when it has them', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Schedule extends CardDef {
      @field startsAt = contains(TimeField);
    }
    let card = new Schedule({
      startsAt: new TimeField({ value: '09:30:15' }),
    });
    await renderCard(getLoader(), card, 'edit');
    const hour = '[data-test-time-input] [data-segment="hour"]';
    assert.dom('[data-test-time-input] [data-segment="second"]').exists();

    card.startsAt = new TimeField({ value: '10:00' });
    await settled();
    assert.dom('[data-test-time-input] [data-segment="second"]').doesNotExist();
    await triggerKeyEvent(hour, 'keydown', 'ArrowUp');
    assert.strictEqual(card.startsAt.value, '11:00');

    card.startsAt = new TimeField({ value: '08:15:45' });
    await settled();
    await triggerKeyEvent(hour, 'keydown', 'ArrowUp');
    assert.strictEqual(
      card.startsAt.value,
      '09:15:45',
      'an outside time with seconds keeps them on the next edit',
    );

    await triggerKeyEvent(
      '[data-test-time-input] [data-segment="second"]',
      'keydown',
      'Backspace',
    );
    assert.strictEqual(card.startsAt.value, '');
    assert
      .dom('[data-test-time-input] [data-segment="second"]')
      .exists('clearing a segment keeps the seconds segment');
  });

  test('edit mode interactions: month/day selects store numbers', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Birthday extends CardDef {
      @field birthday = contains(MonthDayField);
      @field year = contains(YearField);
      static edit = class Edit extends Component<typeof this> {
        <template>
          <@fields.birthday />
          <@fields.year />
          <div data-test-birthday-output>
            <@fields.birthday @format='embedded' />
          </div>
        </template>
      };
    }
    let pick = async (select: string, label: string) => {
      await click(`${select} [data-test-pretui-select-trigger]`);
      let option = openOptions().find((o) => o.textContent?.trim() === label);
      await click(option!);
    };
    let card = new Birthday({
      birthday: new MonthDayField({ month: 5, day: 15 }),
      year: new YearField({ value: 2010 }),
    });
    await renderCard(getLoader(), card, 'edit');
    assert.dom('[data-test-birthday-output]').hasText('May 15');
    assert
      .dom('[data-test-year-select] [data-test-pretui-select-trigger]')
      .hasTextContaining('2010', 'a year outside the list still shows');

    await pick('[data-test-month-select]', 'July');
    await pick('[data-test-day-select]', '4');
    assert.dom('[data-test-birthday-output]').hasText('July 4');
    assert.strictEqual(card.birthday.month, 7);
    assert.strictEqual(card.birthday.day, 4);
  });

  test('edit mode interactions: a quarter stored outside the listed years shows its year', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Report extends CardDef {
      @field period = contains(QuarterField);
      static edit = class Edit extends Component<typeof this> {
        <template><@fields.period /></template>
      };
    }
    let card = new Report({
      period: new QuarterField({ quarter: 2, year: 2010 }),
    });
    await renderCard(getLoader(), card, 'edit');
    let trigger =
      '[data-test-quarter-year-select] [data-test-pretui-select-trigger]';
    assert.dom(trigger).hasTextContaining('2010');

    await click(trigger);
    let options = openOptions();
    assert.strictEqual(options.length, 11, 'the ten years and the stored one');
    assert.dom(options[0]).hasText('2010', 'the list is in year order');

    let currentYear = new Date(TEST_CLOCK_INSTANT).getFullYear();
    await click(
      options.find((o) => o.textContent?.trim() === String(currentYear))!,
    );
    assert.dom(trigger).hasTextContaining(String(currentYear));
    assert.strictEqual(card.period.year, currentYear);
    assert.strictEqual(card.period.quarter, 2, 'the quarter is unchanged');

    await click(trigger);
    await click(openOptions().find((o) => o.textContent?.trim() === '2010')!);
    assert.strictEqual(card.period.year, 2010, '2010 can be picked again');

    card = new Report({ period: new QuarterField({ quarter: 2, year: 2040 }) });
    await renderCard(getLoader(), card, 'edit');
    await click(trigger);
    options = openOptions();
    assert
      .dom(options[options.length - 1])
      .hasText('2040', 'a year after the list comes last');
  });

  test('presentation content reflects configuration', async function (assert) {
    await renderConfiguredField(DateTimeField, '2999-01-01T00:00:00Z', {
      presentation: 'countdown',
      countdownOptions: { label: 'Launch', showControls: true },
    });
    assert.dom('[data-test-countdown]').exists();
    assert.dom('[data-test-countdown]').hasTextContaining('Launch');
    assert.dom('[data-test-countdown-toggle]').exists();
    assert.dom('[data-test-countdown-reset]').exists();

    await renderConfiguredField(DateTimeField, '2020-01-01T00:00:00Z', {
      presentation: 'timeAgo',
      timeAgoOptions: { eventLabel: 'Last Activity' },
    });
    assert.dom('[data-test-relative-time]').exists();
    assert.dom('[data-test-relative-time]').hasTextContaining('Last Activity');
    assert.dom('[data-test-relative-time]').hasTextContaining('ago');

    await renderConfiguredField(DateTimeField, '2024-06-01T10:00:00Z', {
      presentation: 'timeline',
      timelineOptions: { eventName: 'Order Placed', status: 'complete' },
    });
    assert.dom('[data-test-timeline-event]').hasTextContaining('Order Placed');

    await renderConfiguredField(DateTimeField, '2000-01-01T00:00:00Z', {
      presentation: 'expirationWarning',
      expirationOptions: { itemName: 'API Token' },
    });
    assert.dom('[data-test-expiration-warning]').exists();
    assert.dom('[data-test-expiration-warning]').hasTextContaining('API Token');
    assert.dom('[data-test-expiration-warning]').hasTextContaining('Expired');

    await renderConfiguredField(
      DateRangeField,
      buildField(DateRangeField, {
        start: '2024-05-06',
        end: '2024-05-10',
      }),
      { presentation: 'businessDays' },
    );
    assert.dom('[data-test-business-days]').exists();
    assert.dom('[data-test-business-days]').hasTextContaining('Calendar Days:');
    assert.dom('[data-test-business-days]').hasTextContaining('Business Days:');

    await renderConfiguredField(
      TimeField,
      buildField(TimeField, { value: '09:00' }),
      {
        presentation: 'timeSlots',
        timeSlotsOptions: { availableSlots: ['09:00 AM', '10:00 AM'] },
      },
    );
    assert.dom('[data-test-time-slots]').exists();
    await click('[data-test-slot="10:00 AM"]');
    assert
      .dom('[data-test-time-slots]')
      .hasTextContaining('Selected: 10:00 AM');
  });

  test('datetime-stamp field renders correctly', async function (assert) {
    await renderField(DatetimeStampField, '2024-05-01T14:30:00Z');
    assert.dom('[data-test-datetime-stamp-embedded]').exists();
    assert
      .dom('[data-test-datetime-stamp-embedded]')
      .doesNotContainText('No timestamp set', 'timestamp value is displayed');

    await renderField(DatetimeStampField, undefined);
    assert
      .dom('[data-test-datetime-stamp-embedded]')
      .hasTextContaining('No timestamp set');

    await renderField(DatetimeStampField, '2024-05-01T14:30:00Z', 'atom');
    assert.dom('[data-test-datetime-stamp-atom]').exists();
    assert
      .dom('[data-test-datetime-stamp-atom]')
      .doesNotContainText('No timestamp');
  });

  test('day field renders correctly', async function (assert) {
    await renderField(DayField, buildField(DayField, { value: 15 }));
    assert.dom('[data-test-day-embedded]').hasText('15th');

    await renderField(DayField, buildField(DayField, {}));
    assert.dom('[data-test-day-embedded]').hasTextContaining('No day set');

    await renderField(DayField, buildField(DayField, { value: 15 }), 'atom');
    assert.dom('[data-test-day-atom]').exists();
    assert.dom('[data-test-day-atom]').hasTextContaining('15');

    await renderField(DayField, buildField(DayField, { value: 15 }), 'edit');
    assert.dom('[data-test-field-container]').exists();
  });

  test('relative time field supports negative offsets', async function (assert) {
    await renderField(
      RelativeTimeField,
      buildField(RelativeTimeField, { amount: 5, unit: 'days' }),
    );
    assert.dom('[data-test-relative-time-embedded]').hasText('In 5 days');

    await renderField(
      RelativeTimeField,
      buildField(RelativeTimeField, { amount: -3, unit: 'hours' }),
    );
    assert.dom('[data-test-relative-time-embedded]').hasText('In -3 hours');

    await renderField(
      RelativeTimeField,
      buildField(RelativeTimeField, { amount: 2, unit: 'weeks' }),
    );
    assert.dom('[data-test-relative-time-embedded]').hasText('In 2 weeks');

    await renderField(
      RelativeTimeField,
      buildField(RelativeTimeField, { amount: 30, unit: 'minutes' }),
    );
    assert.dom('[data-test-relative-time-embedded]').hasText('In 30 minutes');
  });

  test('edit mode interactions: relative time keeps its amount while the entry is not a number yet', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Reminder extends CardDef {
      @field offset = contains(RelativeTimeField);
    }
    let card = new Reminder({
      offset: new RelativeTimeField({ amount: 5, unit: 'days' }),
    });
    await renderCard(getLoader(), card, 'edit');
    let input = document.querySelector(
      'input[data-test-relative-amount]',
    ) as HTMLInputElement;

    // A number input holding `-` reports an empty value and badInput; setting
    // the value in a test can't produce that state, so it is stood in for.
    Object.defineProperty(input, 'validity', {
      configurable: true,
      value: { badInput: true },
    });
    await fillIn(input, '');
    assert.strictEqual(
      card.offset.amount,
      5,
      'a partial entry keeps the amount',
    );

    delete (input as { validity?: unknown }).validity;
    await fillIn(input, '-3');
    assert.strictEqual(card.offset.amount, -3);
    await fillIn(input, '');
    assert.strictEqual(
      card.offset.amount,
      undefined,
      'clearing the entry clears the amount',
    );
  });

  test('date range edit calendar disables days outside configured minDate/maxDate', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    // A day button is named by its full date, as the calendar labels it.
    let dayName = new Intl.DateTimeFormat('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
    let dayCell = (d: Date) =>
      `[data-test-date-range-calendar] button[aria-label="${dayName.format(d)}"]:not([data-outside])`;
    // Anchor on mid-month days so all asserted cells are rendered in the
    // month the calendar opens on.
    // The same instant the calendar measures from: the field reads the clock
    // through the seam, so a test that asked the real clock what "today" is
    // would be asserting against a different day than the component rendered.
    let now = new Date(TEST_CLOCK_INSTANT);
    let day14 = new Date(now.getFullYear(), now.getMonth(), 14);
    let day15 = new Date(now.getFullYear(), now.getMonth(), 15);
    let day16 = new Date(now.getFullYear(), now.getMonth(), 16);

    await renderConfiguredField(
      DateRangeField,
      buildField(DateRangeField, {}),
      { minDate: day15 },
      'edit',
    );
    await click('[data-test-date-range-trigger]');
    assert
      .dom(dayCell(day14))
      .isDisabled('day before minDate is not selectable');
    assert.dom(dayCell(day15)).isNotDisabled('minDate itself is selectable');
    assert.dom(dayCell(day16)).isNotDisabled('day after minDate is selectable');

    await renderConfiguredField(
      DateRangeField,
      buildField(DateRangeField, {}),
      { maxDate: day15 },
      'edit',
    );
    await click('[data-test-date-range-trigger]');
    assert
      .dom(dayCell(day16))
      .isDisabled('day after maxDate is not selectable');
    assert
      .dom(dayCell(day14))
      .isNotDisabled('day before maxDate is selectable');

    await renderConfiguredField(
      DateRangeField,
      buildField(DateRangeField, {}),
      { minDate: 'today' },
      'edit',
    );
    await click('[data-test-date-range-trigger]');
    assert
      .dom(dayCell(now))
      .isNotDisabled("'today' sentinel keeps today selectable");
    if (now.getDate() > 1) {
      let firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      assert
        .dom(dayCell(firstOfMonth))
        .isDisabled("'today' sentinel disables earlier days this month");
    }

    await renderConfiguredField(
      DateRangeField,
      buildField(DateRangeField, {}),
      {},
      'edit',
    );
    await click('[data-test-date-range-trigger]');
    await click(dayCell(day16));
    await click(dayCell(day14));
    await click('[data-test-date-range-save]');
    let shortDate = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    assert
      .dom('[data-test-date-range-trigger]')
      .hasText(
        `${shortDate.format(day14)} - ${shortDate.format(day16)}`,
        'a range picked in reverse saves earliest day first',
      );
  });

  test('date range edit opens on a range set after the form rendered', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Trip extends CardDef {
      @field dates = contains(DateRangeField);
    }
    let start = new Date(2024, 1, 1);
    let end = new Date(2024, 1, 5);
    let card = new Trip({ dates: new DateRangeField({}) });
    await renderCard(getLoader(), card, 'edit');
    let trigger = '[data-test-date-range-trigger]';
    assert.dom(trigger).hasText('[Select a date]');

    card.dates.start = start;
    card.dates.end = end;
    await click(trigger);
    assert.dom(trigger).hasText('Feb 1, 2024 - Feb 5, 2024');
    await click('[data-test-date-range-save]');
    assert.deepEqual(
      [card.dates.start, card.dates.end],
      [start, end],
      'saving without a pick keeps the range',
    );
  });

  test('date range edit changes the stored range only on Save', async function (assert) {
    provideConsumeContext(PermissionsContextName, { canWrite: true });
    class Trip extends CardDef {
      @field dates = contains(DateRangeField);
    }
    let start = new Date(2024, 0, 1);
    let end = new Date(2024, 0, 5);
    let card = new Trip({ dates: new DateRangeField({ start, end }) });
    await renderCard(getLoader(), card, 'edit');
    let trigger = '[data-test-date-range-trigger]';

    await click(trigger);
    await click('[data-test-date-range-reset]');
    assert.dom(trigger).hasText('[Select a date]', 'Reset clears the pick');
    await click(trigger);
    assert.dom(trigger).hasText('Jan 1, 2024 - Jan 5, 2024');
    assert.deepEqual(
      [card.dates.start, card.dates.end],
      [start, end],
      'closing after Reset keeps the stored range',
    );

    await click(trigger);
    await click(
      '[data-test-date-range-calendar] button[aria-label="Wednesday, January 10, 2024"]:not([data-outside])',
    );
    await click('[data-test-date-range-save]');
    assert.dom(trigger).hasText('Jan 10, 2024 - [Select end date]');
    assert.deepEqual(
      [card.dates.start, card.dates.end],
      [new Date(2024, 0, 10), undefined],
      'saving only a start clears the old end',
    );

    await click(trigger);
    await click('[data-test-date-range-reset]');
    await click('[data-test-date-range-save]');
    assert.dom(trigger).hasText('[Select a date]');
    assert.deepEqual(
      [card.dates.start, card.dates.end],
      [undefined, undefined],
      'saving after Reset empties the field',
    );
  });

  test('edit mode for partial calendar fields renders correctly', async function (assert) {
    await renderField(
      YearField,
      buildField(YearField, { value: 2024 }),
      'edit',
    );
    assert.dom('[data-test-field-container]').exists();

    await renderField(MonthField, buildField(MonthField, { value: 5 }), 'edit');
    assert.dom('[data-test-month-select]').exists();

    await renderField(
      QuarterField,
      buildField(QuarterField, { quarter: 2, year: 2025 }),
      'edit',
    );
    assert.dom('[data-test-field-container]').exists();

    await renderField(
      WeekField,
      buildField(WeekField, { value: '2025-W20' }),
      'edit',
    );
    assert.dom('[data-test-field-container]').exists();
  });
});

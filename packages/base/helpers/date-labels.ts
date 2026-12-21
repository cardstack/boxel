import { nowDate } from './clock';

const DAY_MS = 86400000;

const MONTH_DAY = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});
const MONTH_DAY_YEAR = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

// Milliseconds from an epoch number or a date string. The index stamps card
// `meta` timestamps in epoch seconds, so a number too small to be milliseconds
// is read as seconds.
export function toMs(value: unknown): number | undefined {
  let ms =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Date.parse(value)
        : undefined;
  if (ms === undefined || Number.isNaN(ms)) {
    return undefined;
  }
  return ms < 1e12 ? ms * 1000 : ms;
}

function startOfToday(): number {
  let now = nowDate();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

// 'Today', 'Yesterday', 'Dec 9' this year, 'Dec 9, 2025' before it.
export function dayLabelFor(ms: number): string {
  let today = startOfToday();
  if (ms >= today) {
    return 'Today';
  }
  if (ms >= today - DAY_MS) {
    return 'Yesterday';
  }
  let date = new Date(ms);
  return (
    date.getFullYear() === nowDate().getFullYear() ? MONTH_DAY : MONTH_DAY_YEAR
  ).format(date);
}

// dayLabelFor, with the time of day on Today and Yesterday, where many items
// share the label: 'Today, 3:12 PM'.
export function shortDateTimeLabel(ms: number): string {
  let day = dayLabelFor(ms);
  return ms >= startOfToday() - DAY_MS ? `${day}, ${TIME.format(ms)}` : day;
}

// 'Dec 9, 2026, 3:12 PM'
export function dateTimeLabel(ms: number): string {
  return DATE_TIME.format(ms);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function clockTime(ms: number | null): string {
  return ms === null
    ? ''
    : new Date(ms).toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
      });
}

/** How long ago, as short as a list needs: "now", "4 min", "2 hr", "Dec 3". */
export function ago(ms: number, now: number): string {
  let passed = now - ms;
  if (passed < MINUTE) {
    return 'now';
  }
  if (passed < HOUR) {
    return `${Math.floor(passed / MINUTE)} min`;
  }
  if (passed < DAY) {
    return `${Math.floor(passed / HOUR)} hr`;
  }
  return shortDate(ms);
}

function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

/** A time to come: "at 7:00 PM", "tomorrow at 9:00 AM", "Jan 3 at 9:00 AM". */
export function whenIn(ms: number, now: number): string {
  let dayOf = (at: number) => new Date(at).toDateString();
  let time = `at ${clockTime(ms)}`;
  if (dayOf(ms) === dayOf(now)) {
    return time;
  }
  let tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return dayOf(ms) === tomorrow.toDateString()
    ? `tomorrow ${time}`
    : `${shortDate(ms)} ${time}`;
}

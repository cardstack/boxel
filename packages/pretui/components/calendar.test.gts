// Pretui — Calendar unit tests.
//
// Dates are ISO yyyy-mm-dd strings at every boundary and compare
// lexicographically, so nothing here depends on the runner's locale; the
// visible month/day labels are Intl output and are deliberately not asserted.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness (the scoped-css attribute is stamped, the rules are
// not applied).
import { module, test } from 'qunit';
import { render, click, settled, triggerKeyEvent, waitUntil } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Calendar } from './calendar';
import type { DateRangeValue } from './calendar';

function cal(): HTMLElement {
  return document.querySelector('[data-test-pretui-calendar]') as HTMLElement;
}
/** A day button of the month in view (never one of the grey outside cells). */
function day(n: number): HTMLButtonElement {
  return Array.from(cal().querySelectorAll('.pretui-cal-day:not([data-outside])')).find(
    (b) => b.textContent?.trim() === String(n),
  ) as HTMLButtonElement;
}
function selectedDays(): string[] {
  return Array.from(cal().querySelectorAll('[data-selected]')).map((b) => b.textContent?.trim() as string);
}
function inRange(): string[] {
  return Array.from(cal().querySelectorAll('.pretui-cal-day:not([data-outside])[data-in-range]')).map((b) => b.textContent?.trim() as string);
}
/** Shows or hides the second month, as the inert container query would, and
 * waits two frames, by which time the ResizeObserver has reported. */
async function showSecondMonth(shown: boolean) {
  (cal().querySelectorAll('[data-test-pretui-calendar-panel]')[1] as HTMLElement).style.display = shown ? '' : 'none';
  let done = false;
  requestAnimationFrame(() => requestAnimationFrame(() => (done = true)));
  await waitUntil(() => done, { timeout: 2000 });
  await settled();
}
function tabStop(): HTMLElement {
  return cal().querySelector('[data-test-pretui-calendar-day][tabindex="0"]') as HTMLElement;
}
const isDisplayed = (el: HTMLElement) => el.getClientRects().length > 0;

module('Pretui | components/calendar', function (hooks) {
  setupCardTest(hooks);

  test('opens on the month of its value, with a 42-cell grid and named nav buttons', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' /></template>);
    assert.strictEqual(cal().dataset['mode'], 'single');
    assert.strictEqual(cal().querySelectorAll('.pretui-cal-day').length, 42, 'six rows of seven, so the grid never jumps height');
    assert.strictEqual(cal().querySelectorAll('.pretui-cal-weekday').length, 7);
    assert.ok(cal().querySelector('[aria-label="Previous month"]'));
    assert.ok(cal().querySelector('[aria-label="Next month"]'));
    assert.deepEqual(selectedDays(), ['14']);
    assert.strictEqual(day(14).getAttribute('aria-pressed'), 'true', 'the selection is exposed as a pressed toggle');
    assert.strictEqual(day(15).getAttribute('aria-pressed'), 'false');
    assert.true((day(14).getAttribute('aria-label') ?? '').length > 5, 'each day is named in full, not just a number');
  });

  test('picks a day, reporting the ISO string', async function (assert) {
    let seen: string[] = [];
    const record = (iso: string) => seen.push(iso);
    await render(<template><Calendar @defaultValue='2026-03-14' @onValueChange={{record}} /></template>);
    await click(day(20));
    assert.deepEqual(seen, ['2026-03-20']);
    assert.deepEqual(selectedDays(), ['20']);
  });

  test('a controlled @value holds still and reports the request', async function (assert) {
    let seen: string[] = [];
    const record = (iso: string) => seen.push(iso);
    await render(<template><Calendar @value='2026-03-14' @onValueChange={{record}} /></template>);
    await click(day(20));
    assert.deepEqual(seen, ['2026-03-20']);
    assert.deepEqual(selectedDays(), ['14'], 'the owner decides');
  });

  test('the nav buttons move the view a month at a time', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' /></template>);
    let march = cal().querySelector('.pretui-cal-month')?.textContent;
    await click('[aria-label="Next month"]');
    assert.notStrictEqual(cal().querySelector('.pretui-cal-month')?.textContent, march);
    assert.deepEqual(selectedDays(), [], 'the 14th of March is not in the April grid');
    assert.strictEqual(document.activeElement, cal().querySelector('[aria-label="Next month"]'), 'the pressed button keeps focus');
    await click('[aria-label="Previous month"]');
    assert.deepEqual(selectedDays(), ['14'], 'and back');
    assert.strictEqual(document.activeElement, cal().querySelector('[aria-label="Previous month"]'), 'and so does the previous-month button');
  });

  test('a month button keeps focus after the arrow keys have moved through days', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' /></template>);
    await triggerKeyEvent(day(14), 'keydown', 'ArrowRight');
    await click('[aria-label="Next month"]');
    await click('[aria-label="Previous month"]');
    assert.strictEqual(document.activeElement, cal().querySelector('[aria-label="Previous month"]'), 'the 15th returning to view does not take focus');
  });

  test('after paging, the arrow keys move from the day that holds the tab stop', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' /></template>);
    let month = () => cal().querySelector('.pretui-cal-month')?.textContent;
    await click('[aria-label="Next month"]');
    let april = month();
    await triggerKeyEvent(day(1), 'keydown', 'ArrowRight');
    assert.strictEqual(month(), april, 'the view stays on the paged month');
    assert.strictEqual(document.activeElement, day(2));
  });

  test('with an out-of-range value, the arrow keys move from the tab stop', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-05' @minDate='2026-03-10' /></template>);
    await triggerKeyEvent(day(10), 'keydown', 'ArrowRight');
    assert.strictEqual(document.activeElement, day(11));
  });

  test('paging a multi-month view keeps focus on the pressed button', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' @months={{2}} /></template>);
    let nextButtons = () => cal().querySelectorAll('[aria-label="Next month"]');
    await click(nextButtons()[1] as HTMLElement);
    assert.strictEqual(document.activeElement, nextButtons()[1], 'the second panel keeps its button');
  });

  test('arrowing past the last day moves focus into the next month', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-31' /></template>);
    let month = cal().querySelector('.pretui-cal-month')?.textContent;
    await triggerKeyEvent(day(31), 'keydown', 'ArrowRight');
    assert.notStrictEqual(cal().querySelector('.pretui-cal-month')?.textContent, month, 'the view turns the page');
    assert.strictEqual(document.activeElement, day(1), 'and the 1st takes focus');
  });

  test('range mode: first click sets the start, the second completes it, reversed picks are swapped', async function (assert) {
    let seen: { start: string | null; end: string | null }[] = [];
    const record = (r: { start: string | null; end: string | null }) => seen.push(r);
    const START: DateRangeValue = { start: '2026-03-01' };
    await render(<template><Calendar @mode='range' @defaultRange={{START}} @onRangeChange={{record}} /></template>);
    assert.strictEqual(cal().dataset['mode'], 'range');
    // the seed has a start and no end, so the next click completes THAT range
    await click(day(20));
    assert.deepEqual(seen, [{ start: '2026-03-01', end: '2026-03-20' }]);
    assert.strictEqual(day(1).dataset['rangeStart'], 'true');
    assert.strictEqual(day(20).dataset['rangeEnd'], 'true');

    // a complete range: the next click starts over
    await click(day(20));
    assert.deepEqual(seen[1], { start: '2026-03-20', end: null });
    await click(day(10));
    assert.deepEqual(seen[2], { start: '2026-03-10', end: '2026-03-20' }, 'picked in reverse, so swapped');
    assert.strictEqual(day(10).dataset['rangeStart'], 'true');
    assert.strictEqual(day(20).dataset['rangeEnd'], 'true');
    assert.deepEqual(inRange(), ['11', '12', '13', '14', '15', '16', '17', '18', '19'], 'the days strictly between');
  });

  test('min and max dates disable the days outside them', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' @minDate='2026-03-10' @maxDate='2026-03-20' /></template>);
    assert.true(day(9).disabled);
    assert.false(day(10).disabled);
    assert.false(day(20).disabled);
    assert.true(day(21).disabled);
  });

  test('arrow keys move the roving focus target through the grid', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' /></template>);
    let roving = () => cal().querySelector('.pretui-cal-day[tabindex="0"]')?.textContent?.trim();
    assert.strictEqual(roving(), '14', 'one tab stop: the selected day');
    await triggerKeyEvent(day(14), 'keydown', 'ArrowRight');
    assert.strictEqual(roving(), '15');
    await triggerKeyEvent(day(15), 'keydown', 'ArrowDown');
    assert.strictEqual(roving(), '22', 'a week');
    await triggerKeyEvent(day(22), 'keydown', 'ArrowUp');
    await triggerKeyEvent(day(15), 'keydown', 'ArrowLeft');
    assert.strictEqual(roving(), '14');
  });

  test('renders several months side by side and disables everything on request', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' @months={{2}} /></template>);
    assert.strictEqual(cal().dataset['multi'], 'true');
    assert.strictEqual(cal().querySelectorAll('.pretui-cal-panel').length, 2);

    await render(<template><Calendar @defaultValue='2026-03-14' @disabled={{true}} /></template>);
    assert.true(Array.from(cal().querySelectorAll('.pretui-cal-day')).every((b) => (b as HTMLButtonElement).disabled));
  });

  test('with the second month hidden, the arrow keys turn the page instead of entering it', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-09-28' @months={{2}} /></template>);
    await showSecondMonth(false);
    for (let [from, key, to] of [
      [28, 'ArrowDown', 5],
      [5, 'ArrowUp', 28],
      [30, 'ArrowRight', 1],
      [1, 'ArrowLeft', 30],
    ] as const) {
      await triggerKeyEvent(day(from), 'keydown', key);
      assert.strictEqual(document.activeElement, day(to), `${key} from the ${from}th focuses the ${to}th`);
      assert.strictEqual(tabStop(), day(to), 'which is the tab stop');
      assert.true(isDisplayed(tabStop()), 'in the displayed month');
    }
  });

  test('with the second month hidden, arrowing in range mode paints the span from a visible day', async function (assert) {
    const START: DateRangeValue = { start: '2026-09-28' };
    await render(<template><Calendar @mode='range' @defaultRange={{START}} @months={{2}} /></template>);
    await showSecondMonth(false);
    await triggerKeyEvent(day(28), 'keydown', 'ArrowDown');
    assert.strictEqual(document.activeElement, day(5));
    assert.true(isDisplayed(tabStop()));
    assert.strictEqual(day(5).dataset['rangeEnd'], 'true');
  });

  test('with the second month hidden, paging back leaves the tab stop on a visible day', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-09-28' @months={{2}} /></template>);
    await showSecondMonth(false);
    await click('[aria-label="Previous month"]');
    assert.true(isDisplayed(tabStop()));
  });

  test('the tab stop leaves the second month when that month becomes hidden', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-09-28' @months={{2}} /></template>);
    let month = () => cal().querySelector('[data-test-pretui-calendar-month]')?.textContent;
    let september = month();
    await triggerKeyEvent(day(28), 'keydown', 'ArrowDown');
    assert.strictEqual(month(), september, 'both months are displayed, so the view stays');
    assert.strictEqual(document.activeElement, tabStop());
    assert.strictEqual(tabStop().closest('[data-test-pretui-calendar-panel]'), cal().querySelectorAll('[data-test-pretui-calendar-panel]')[1]);

    await showSecondMonth(false);
    assert.true(isDisplayed(tabStop()));
    await showSecondMonth(true);
    assert.strictEqual(tabStop().textContent?.trim(), '5', 'and returns to the day it was on');
  });

  test('the next button stops once the displayed months reach the max date', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-10-14' @maxDate='2026-11-10' @months={{2}} /></template>);
    let next = () => cal().querySelector('[aria-label="Next month"]') as HTMLButtonElement;
    assert.true(next().disabled, 'the second month holds the max date');
    await showSecondMonth(false);
    assert.false(next().disabled, 'with that month hidden, there is a month to page to');
    await click(next());
    assert.true(next().disabled);
  });

  test('a month button that disables itself hands focus to the tab stop, without the test attributes', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-03-14' @minDate='2026-02-01' /></template>);
    let root = cal();
    // Production builds strip data-test-*.
    root.removeAttribute('data-test-pretui-calendar');
    let prev = root.querySelector('[aria-label="Previous month"]') as HTMLButtonElement;
    await click(prev);
    assert.true(prev.disabled);
    assert.strictEqual(document.activeElement, root.querySelector('[data-test-pretui-calendar-day][tabindex="0"]'));
  });

  test('when the month of the focused day becomes hidden, the view turns to it and the day keeps focus', async function (assert) {
    await render(<template><Calendar @defaultValue='2026-10-28' @months={{2}} /></template>);
    let month = () => cal().querySelector('[data-test-pretui-calendar-month]')?.textContent;
    let october = month();
    await triggerKeyEvent(day(28), 'keydown', 'ArrowDown');
    assert.strictEqual(month(), october);
    await showSecondMonth(false);
    assert.notStrictEqual(month(), october);
    assert.strictEqual(document.activeElement, tabStop());
    assert.strictEqual(tabStop().textContent?.trim(), '4');
    assert.true(isDisplayed(tabStop()));
  });

  test('a month becoming hidden takes no focus from outside the grid', async function (assert) {
    await render(<template><button type='button' data-test-elsewhere>Elsewhere</button><Calendar @defaultValue='2026-10-28' @months={{2}} /></template>);
    let month = () => cal().querySelector('[data-test-pretui-calendar-month]')?.textContent;
    let october = month();
    await triggerKeyEvent(day(28), 'keydown', 'ArrowDown');
    let elsewhere = document.querySelector('[data-test-elsewhere]') as HTMLElement;
    elsewhere.focus();
    await showSecondMonth(false);
    assert.strictEqual(document.activeElement, elsewhere);
    assert.strictEqual(month(), october);
  });
});

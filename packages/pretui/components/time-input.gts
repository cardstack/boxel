// Pretui — TimeInput: a segmented HH:MM time field.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
// type-only gap: 'ember-modifier' resolves at realm runtime; glint cannot see
// it here (accepted parse baseline, same as affix.gts / button.gts)
import { modifier } from 'ember-modifier';
import { listen } from '../focus';

// Transcribed from wa-time-input's segmented field (the Calendar family's
// clock — same segmented spinbutton grammar the date pickers speak, applied
// to hours and minutes): HH:MM segments plus optional seconds and an AM/PM
// segment in 12-hour mode. Kept WA semantics: arrow keys wrap within a
// segment's bounds with NO carry into neighbors (native <input type='time'>
// behavior), digits type through with the two-digit buffer rule (6 in a
// minute segment commits + advances; 1 buffers awaiting a second digit),
// 'a'/'p' set the day period, Backspace/Delete clear a segment. Wire format
// is WA's: 'HH:MM', or 'HH:MM:SS' with @withSeconds — @onValueChange
// receives it when all segments are filled, and '' when the value becomes
// incomplete. Dropped (wave-0, documented): the popup column picker +
// Now button (wa-popup machinery), min/max/step constraints, locale-aware
// segment order (fixed H:M:S + trailing AM/PM), form association.
// Departure from WA, forced by realm law: WA seeds an empty segment from the
// CURRENT TIME on its first arrow step. Realm code may not read the clock
// (no Date.now / new Date), so the seed is a reference time the caller
// supplies — @now, the same argument RelativeTime takes — defaulting to each
// segment's minimum (00 / 00 / 00 / AM) when it is omitted. Seeding is
// therefore deterministic and testable, which the upstream is not.
// Home/End are handled (the ARIA spinbutton pattern requires them; WA omits
// them), the segments carry aria-disabled, the focus outline is
// forced-colors-safe, and the colon separator comes from the precomputed
// segment view.
// Touch: the segments only answer the keyboard, and with the popup picker
// dropped a touch device has no other way in. So the field also renders a
// native <input type='time'> over the same segment state, and an
// (any-pointer: coarse) rule swaps it in for the segments — a tap opens the
// platform's own time picker (the iOS wheel). Any touch pointer, not just a
// primary one, so a touchscreen laptop's tap works too; the native control
// still takes a mouse and keyboard there. Hidden with display: none
// otherwise, it is out of the tab order and the accessibility tree.
// The native control's 12/24-hour display follows the device locale, not
// @hourCycle; the wire value is 24-hour either way.

export type TimeInputHourCycle = '24' | '12';

type TimeField = 'hour' | 'minute' | 'second' | 'dayPeriod';

interface TimeSegs {
  hh: number | null; // wire hour, 0-23
  mm: number | null;
  ss: number | null;
  dp: 0 | 1 | null; // 0 = AM, 1 = PM; display state for 12-hour mode
}

// the reference time an empty segment steps from — every member resolved,
// so stepField never has to reason about holes
interface TimeSeed {
  hh: number;
  mm: number;
  ss: number;
  dp: 0 | 1;
}

interface TimeSegmentView {
  part: TimeField;
  text: string;
  ariaLabel: string;
  min: number;
  max: number;
  now: number | undefined;
  valueText: string;
  empty: boolean;
  /** a ':' literal follows this segment */
  colonAfter: boolean;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

// On a touch device the native control is the only part of the field that
// can be operated, so it carries the group's name — including an aria-label
// or aria-labelledby a caller set on the group through ...attributes, which
// @label alone would miss. The label argument re-runs this when @label
// changes; a caller changing its own attribute later is not seen.
const nameFromGroup = modifier(
  (input: HTMLInputElement, [_label]: [string]) => {
    let group = input.parentElement;
    for (let attr of ['aria-label', 'aria-labelledby']) {
      let value = group?.getAttribute(attr);
      if (value) input.setAttribute(attr, value);
      else input.removeAttribute(attr);
    }
  },
);

function parseWire(v: string | undefined): TimeSegs {
  let m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(v ?? '');
  if (!m) return { hh: null, mm: null, ss: null, dp: null };
  let hh = Number(m[1]);
  let mm = Number(m[2]);
  let ss = m[3] === undefined ? null : Number(m[3]);
  if (hh > 23 || mm > 59 || (ss ?? 0) > 59) {
    return { hh: null, mm: null, ss: null, dp: null };
  }
  return { hh, mm, ss, dp: hh < 12 ? 0 : 1 };
}

// WA's typeNumericSegment: shared two-digit buffer logic for any [min, max]
// segment. First digit commits immediately (partial display); a digit that
// could never take a second digit advances at once; overflow replaces.
function typeDigit(
  buffer: string,
  digit: string,
  min: number,
  max: number,
): { value: number | null; buffer: string; advance: boolean } {
  let d = Number(digit);
  if (buffer === '') {
    if (d === 0 && min === 0) return { value: 0, buffer: '0', advance: false };
    if (d === 0) return { value: null, buffer: '0', advance: false };
    if (d * 10 > max) {
      return {
        value: Math.min(max, Math.max(min, d)),
        buffer: '',
        advance: true,
      };
    }
    return { value: d, buffer: digit, advance: false };
  }
  let combined = Number(buffer + digit);
  if (combined >= min && combined <= max) {
    return { value: combined, buffer: '', advance: true };
  }
  if (buffer === '0' && d === 0) {
    return { value: min === 0 ? 0 : null, buffer: '0', advance: false };
  }
  return typeDigit('', digit, min, max);
}

export interface TimeInputSignature {
  Args: {
    /** wire value — 'HH:MM', or 'HH:MM:SS' when @withSeconds */
    value?: string | null;
    defaultValue?: string;
    withSeconds?: boolean;
    /** '24' (default) or '12' — 12 adds the AM/PM segment */
    hourCycle?: TimeInputHourCycle;
    disabled?: boolean;
    /** group label announced by assistive tech — 'Time' default */
    label?: string;
    /**
     * Reference time an EMPTY segment steps from on its first arrow press —
     * same wire shape as @value ('HH:MM' or 'HH:MM:SS'). Realm code may not
     * read the clock, so pass the app's own clock here to get
     * wa-time-input's seed-from-now; omitted, each segment seeds from its
     * minimum (00 / 00 / 00 / AM), which keeps stepping deterministic.
     */
    now?: string;
    /** receives the wire string when complete, '' when incomplete */
    onValueChange?: (value: string) => void;
  };
  Element: HTMLDivElement;
}

export class TimeInput extends Component<TimeInputSignature> {
  // internal segment state — hour always stored in wire (24h) form so a
  // mid-session @hourCycle flip stays coherent
  private seedSegs = parseWire(this.args.value ?? this.args.defaultValue);
  @tracked hh: number | null = this.seedSegs.hh;
  @tracked mm: number | null = this.seedSegs.mm;
  @tracked ss: number | null = this.seedSegs.ss;
  @tracked dp: 0 | 1 | null = this.seedSegs.dp;
  // last wire string this component emitted (or accepted at construction) —
  // while @value echoes it, internal partial edits stay on display; a
  // different external @value wins and repaints the segments
  // A null value is empty, as card fields hand an unset time in, not a value
  // set from outside: read as one, it would repaint over the hour being typed.
  @tracked emitted: string | undefined = this.args.value ?? undefined;
  // Once an outside value is on screen it stays there until the next edit,
  // even if @value later returns to the last emitted string: the segments
  // still hold the edit it replaced. A plain field, set while reading
  // `effective`, and cleared by commit.
  private outsideShown = false;

  // two-digit type-through buffer; plain fields — display rides the
  // tracked segment values, the buffer only shapes the next keystroke
  private buffer = '';
  private bufferField: TimeField | null = null;

  get hourCycle(): TimeInputHourCycle {
    return this.args.hourCycle ?? '24';
  }
  get is12() {
    return this.hourCycle === '12';
  }
  get label() {
    return this.args.label ?? 'Time';
  }
  // NO clock read: the seed is whatever @now the caller handed us, and each
  // segment's minimum otherwise.
  private get seed(): TimeSeed {
    let s = parseWire(this.args.now);
    return { hh: s.hh ?? 0, mm: s.mm ?? 0, ss: s.ss ?? 0, dp: s.dp ?? 0 };
  }
  get effective(): TimeSegs {
    let external = this.args.value === null ? '' : this.args.value;
    // read on every path, so the next commit repaints even while an outside
    // value is showing
    let internal = { hh: this.hh, mm: this.mm, ss: this.ss, dp: this.dp };
    let emitted = this.emitted ?? '';
    if (external !== undefined && (this.outsideShown || external !== emitted)) {
      this.outsideShown = true;
      return parseWire(external);
    }
    return internal;
  }
  private isComplete(s: TimeSegs) {
    return (
      s.hh !== null &&
      s.mm !== null &&
      (!this.args.withSeconds || s.ss !== null) &&
      (!this.is12 || s.dp !== null)
    );
  }
  get complete() {
    return this.isComplete(this.effective);
  }
  private wireOf(s: TimeSegs): string {
    if (!this.isComplete(s)) return '';
    let base = `${pad2(s.hh as number)}:${pad2(s.mm as number)}`;
    return this.args.withSeconds ? `${base}:${pad2(s.ss ?? 0)}` : base;
  }
  // display hour in the active cycle
  private displayHour(s: TimeSegs): number | null {
    if (s.hh === null) return null;
    return this.is12 ? s.hh % 12 || 12 : s.hh;
  }
  get segmentViews(): TimeSegmentView[] {
    let s = this.effective;
    let views: TimeSegmentView[] = [];
    let dh = this.displayHour(s);
    views.push({
      part: 'hour',
      text: dh === null ? '––' : pad2(dh),
      ariaLabel: 'Hour',
      min: this.is12 ? 1 : 0,
      max: this.is12 ? 12 : 23,
      now: dh ?? undefined,
      valueText: dh === null ? 'Empty' : String(dh),
      empty: dh === null,
      colonAfter: true,
    });
    views.push({
      part: 'minute',
      text: s.mm === null ? '––' : pad2(s.mm),
      ariaLabel: 'Minute',
      min: 0,
      max: 59,
      now: s.mm ?? undefined,
      valueText: s.mm === null ? 'Empty' : String(s.mm),
      empty: s.mm === null,
      colonAfter: Boolean(this.args.withSeconds),
    });
    if (this.args.withSeconds) {
      views.push({
        part: 'second',
        text: s.ss === null ? '––' : pad2(s.ss),
        ariaLabel: 'Second',
        min: 0,
        max: 59,
        now: s.ss ?? undefined,
        valueText: s.ss === null ? 'Empty' : String(s.ss),
        empty: s.ss === null,
        colonAfter: false,
      });
    }
    if (this.is12) {
      views.push({
        part: 'dayPeriod',
        text: s.dp === null ? '––' : s.dp === 0 ? 'AM' : 'PM',
        ariaLabel: 'AM/PM',
        min: 0,
        max: 1,
        now: s.dp ?? undefined,
        valueText: s.dp === null ? 'Empty' : s.dp === 0 ? 'AM' : 'PM',
        empty: s.dp === null,
        colonAfter: false,
      });
    }
    return views;
  }

  private commit(next: TimeSegs) {
    this.hh = next.hh;
    this.mm = next.mm;
    this.ss = next.ss;
    this.dp = next.dp;
    let wire = this.wireOf(next);
    // compared with the value the owner holds, not the last one reported,
    // so a value a controlled owner turned down is reported again when it
    // is chosen again. A null value is empty here too, as `effective` reads it.
    let held = this.args.value === null ? '' : this.args.value;
    if (wire !== (held ?? this.emitted ?? '')) {
      this.args.onValueChange?.(wire);
    }
    this.emitted = wire;
    this.outsideShown = false;
  }
  private clearBufferState() {
    this.buffer = '';
    this.bufferField = null;
  }
  private focusField(from: EventTarget | null, part: TimeField | undefined) {
    if (!part) return;
    let root = (from as HTMLElement | null)?.closest('.pretui-time');
    root
      ?.querySelector<HTMLElement>(`[data-segment='${part}']`)
      ?.focus();
  }
  private neighborField(part: TimeField, dir: -1 | 1): TimeField | undefined {
    let order: TimeField[] = ['hour', 'minute'];
    if (this.args.withSeconds) order.push('second');
    if (this.is12) order.push('dayPeriod');
    let i = order.indexOf(part) + dir;
    return order[i];
  }
  // WA stepTimeSegment: wrap within bounds, no carry. An empty segment lands
  // on the seed (see @now) rather than stepping off it, so the first press
  // is always a legible jump to a known value.
  private stepField(part: TimeField, delta: -1 | 1) {
    let s = { ...this.effective };
    let seed = this.seed;
    if (part === 'dayPeriod') {
      s.dp = s.dp === null ? seed.dp : s.dp === 0 ? 1 : 0;
      if (s.hh !== null) s.hh = (s.hh % 12) + (s.dp === 1 ? 12 : 0);
      this.commit(s);
      return;
    }
    if (part === 'minute') {
      s.mm = s.mm === null ? seed.mm : (s.mm + 60 + delta) % 60;
    } else if (part === 'second') {
      s.ss = s.ss === null ? seed.ss : (s.ss + 60 + delta) % 60;
    } else if (this.is12) {
      let dh = this.displayHour(s);
      let nextDh =
        dh === null ? seed.hh % 12 || 12 : ((dh - 1 + 12 + delta) % 12) + 1;
      let pm = s.dp === 1 || (s.dp === null && s.hh !== null && s.hh >= 12);
      s.hh = (nextDh % 12) + (pm ? 12 : 0);
    } else {
      s.hh = s.hh === null ? seed.hh : (s.hh + 24 + delta) % 24;
    }
    this.commit(s);
  }
  // ARIA spinbutton pattern: Home/End jump to the segment's bounds. WA ships
  // neither — this is the keyboard path its time field is missing.
  private extremeField(part: TimeField, which: 'min' | 'max') {
    let s = { ...this.effective };
    if (part === 'dayPeriod') {
      s.dp = which === 'min' ? 0 : 1;
      if (s.hh !== null) s.hh = (s.hh % 12) + (s.dp === 1 ? 12 : 0);
    } else if (part === 'minute') {
      s.mm = which === 'min' ? 0 : 59;
    } else if (part === 'second') {
      s.ss = which === 'min' ? 0 : 59;
    } else if (this.is12) {
      s = this.setDisplayHour(which === 'min' ? 1 : 12, s);
    } else {
      s.hh = which === 'min' ? 0 : 23;
    }
    this.commit(s);
  }
  private setDisplayHour(dh: number, s: TimeSegs): TimeSegs {
    if (!this.is12) return { ...s, hh: dh };
    let pm = s.dp === 1;
    return { ...s, hh: (dh % 12) + (pm ? 12 : 0) };
  }

  handleSegmentKeyDown = (part: TimeField, ev: Event) => {
    if (this.args.disabled) return;
    let e = ev as KeyboardEvent;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      this.clearBufferState();
      this.stepField(part, e.key === 'ArrowUp' ? 1 : -1);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      this.clearBufferState();
      this.focusField(e.target, this.neighborField(part, e.key === 'ArrowLeft' ? -1 : 1));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      this.clearBufferState();
      this.extremeField(part, e.key === 'Home' ? 'min' : 'max');
    } else if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      this.clearBufferState();
      let s = { ...this.effective };
      if (part === 'hour') s.hh = null;
      else if (part === 'minute') s.mm = null;
      else if (part === 'second') s.ss = null;
      else s.dp = null;
      this.commit(s);
    } else if (part === 'dayPeriod' && /^[apAP]$/.test(e.key)) {
      e.preventDefault();
      let s = { ...this.effective };
      s.dp = e.key === 'a' || e.key === 'A' ? 0 : 1;
      if (s.hh !== null) s.hh = (s.hh % 12) + (s.dp === 1 ? 12 : 0);
      this.commit(s);
    } else if (/^[0-9]$/.test(e.key) && part !== 'dayPeriod') {
      e.preventDefault();
      if (this.bufferField !== part) this.clearBufferState();
      let s = { ...this.effective };
      let bounds =
        part === 'hour'
          ? this.is12
            ? { min: 1, max: 12 }
            : { min: 0, max: 23 }
          : { min: 0, max: 59 };
      let r = typeDigit(this.buffer, e.key, bounds.min, bounds.max);
      this.buffer = r.buffer;
      this.bufferField = r.buffer ? part : null;
      if (part === 'hour') {
        s = r.value === null ? { ...s, hh: null } : this.setDisplayHour(r.value, s);
      } else if (part === 'minute') {
        s.mm = r.value;
      } else {
        s.ss = r.value;
      }
      this.commit(s);
      if (r.advance) {
        this.focusField(e.target, this.neighborField(part, 1));
      }
    }
  };
  // A click on the field's face, between or beside the digits, starts at the
  // first empty segment, or the first one, as a native time input does.
  handleGroupClick = (ev: Event) => {
    if (this.args.disabled) return;
    let target = ev.target as HTMLElement;
    if (target.closest('[data-segment], [data-time-native]')) return;
    let segments = [
      ...(ev.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(
        '[data-segment]',
      ),
    ];
    (segments.find((s) => s.dataset['empty'] === 'true') ?? segments[0])?.focus();
  };
  // The face itself can't take focus, so a press on it would blur the
  // segment being typed in and the field would read as left. Focus stays
  // put until the click moves it. Bound with `listen`, as Autocomplete's
  // press is: nothing acts on the down edge, it only declines to move focus.
  handleGroupMouseDown = (ev: Event) => {
    if (this.args.disabled) return;
    let target = ev.target as HTMLElement;
    if (target.closest('[data-segment], [data-time-native]')) return;
    ev.preventDefault();
  };

  handleSegmentBlur = (_ev: Event) => {
    this.clearBufferState();
  };

  // the touch control's value: the wire string, '' while incomplete
  get nativeValue(): string {
    return this.wireOf(this.effective);
  }
  // A native time input may report seconds (or fractions of one) the field
  // isn't showing, or omit seconds entirely — iOS Safari's picker has no
  // seconds column and always writes HH:mm — so normalize to the wire shape
  // before committing, keeping the seconds the field already holds when the
  // platform reports none. '' (the platform's Reset) clears every segment.
  // Wired to change alone: the platforms fire input alongside it for each
  // value the control takes, so listening to both would commit every value
  // twice. iOS fires the pair each time the wheel settles, so an owner hears
  // each position the wheel stops on, as it would from any native input.
  handleNativeChange = (ev: Event) => {
    if (this.args.disabled) return;
    let input = ev.target as HTMLInputElement;
    this.clearBufferState();
    let s = parseWire(input.value.replace(/\.\d+$/, ''));
    if (s.hh !== null) {
      s.ss = this.args.withSeconds ? (s.ss ?? this.effective.ss ?? 0) : null;
    }
    let picked = this.wireOf(s);
    this.commit(s);
    // A controlled owner that keeps a different @value gets it back on
    // screen, the same way the segments stay on the held value. Only then:
    // rewriting the value under an open picker can move its wheel.
    if (this.nativeValue !== picked) {
      input.value = this.nativeValue;
    }
  };

  <template>
    {{! The face's click only moves focus to a segment, which the keyboard
        reaches on its own; it isn't a control of its own. }}
    {{! template-lint-disable no-invalid-interactive }}
    <div
      class='pretui-time'
      role='group'
      aria-label={{this.label}}
      data-complete={{if this.complete 'true'}}
      data-disabled={{if @disabled 'true'}}
      data-test-pretui-time-input
      ...attributes
      {{listen 'mousedown' this.handleGroupMouseDown}}
      {{on 'click' this.handleGroupClick}}
    >
      {{#each this.segmentViews key='part' as |seg|}}
        <div
          class='pretui-time-seg'
          role='spinbutton'
          tabindex={{if @disabled '-1' '0'}}
          aria-label={{seg.ariaLabel}}
          aria-valuemin={{seg.min}}
          aria-valuemax={{seg.max}}
          aria-valuenow={{seg.now}}
          aria-valuetext={{seg.valueText}}
          aria-disabled={{if @disabled 'true'}}
          data-segment={{seg.part}}
          data-empty={{if seg.empty 'true'}}
          {{on 'keydown' (fn this.handleSegmentKeyDown seg.part)}}
          {{on 'blur' this.handleSegmentBlur}}
        >{{seg.text}}</div>
        {{#if seg.colonAfter}}
          <span
            class='pretui-time-literal'
            aria-hidden='true'
            data-test-pretui-time-literal
          >:</span>
        {{/if}}
      {{/each}}
      <input
        class='pretui-time-native'
        type='time'
        step={{if @withSeconds '1'}}
        value={{this.nativeValue}}
        disabled={{@disabled}}
        aria-label={{this.label}}
        {{nameFromGroup this.label}}
        {{on 'change' this.handleNativeChange}}
        data-time-native
        data-test-pretui-time-native
      />
    </div>
    <style scoped>
      @layer PretComponent {
        /* the whole group wears the Pretui Input dress; segments live inside
           one field face and take the focus treatment individually */
        .pretui-time {
          display: inline-flex;
          align-items: center;
          gap: 1px;
          height: var(
            --pretui-row-h,
            var(--pretui-field-h, var(--control-h, 28px))
          );
          padding: 0 7px;
          border-radius: var(--radius);
          background: var(--field, var(--boxel-light));
          box-shadow: 0 0 0 1px var(--input);
          font-size: var(--pretui-field-font-size, var(--text-ui-md, 12.5px));
          letter-spacing: var(--track-ui, 0.01em);
          font-variant-numeric: tabular-nums;
          color: var(--foreground);
          cursor: pointer;
        }
        /* the face rings while any segment has focus, like the other
           inputs; the segment itself is highlighted below */
        .pretui-time:focus-within {
          box-shadow:
            0 0 0 1px var(--input),
            0 0 0 2px var(--ring);
        }
        .pretui-time[data-disabled] {
          opacity: 0.45;
        }
        .pretui-time[data-disabled],
        .pretui-time[data-disabled] .pretui-time-seg {
          cursor: not-allowed;
        }
        .pretui-time-seg {
          padding: 1px 3px;
          border-radius: 5px;
          cursor: pointer;
          user-select: none;
        }
        .pretui-time-seg[data-empty] {
          color: var(--muted-foreground);
        }
        /* segments take the native date/time-field treatment — the focused
           segment is HIGHLIGHTED rather than ringed, because a ring inside a
           one-field face reads as a second field. The transparent outline is
           inert normally and becomes the visible indicator under
           forced-colors, where a background swap is discarded. It follows
           focus however it arrived, a click included, as a native time
           input's selected segment does. */
        .pretui-time-seg:focus {
          outline: 2px solid transparent;
          outline-offset: -1px;
          background: var(--ring);
          color: var(--primary-foreground);
        }
        .pretui-time-seg[data-segment='dayPeriod'] {
          margin-left: 4px;
          font-size: 0.92em;
          font-weight: 500;
        }
        .pretui-time-literal {
          color: var(--muted-foreground);
        }
        .pretui-time-native {
          display: none;
        }
        /* touch: the native control replaces the segments inside the same
           field face, at the 44px (2.75rem) touch-target floor. Its type is
           at least 16px, the size below which iOS Safari zooms the page when
           an input takes focus — a CSS-px threshold, so not a rem. */
        @media (any-pointer: coarse) {
          .pretui-time {
            height: auto;
            min-height: 2.75rem;
            padding: 0;
          }
          .pretui-time-seg,
          .pretui-time-literal {
            display: none;
          }
          .pretui-time-native {
            display: block;
            min-width: 6.5em;
            min-height: 2.75rem;
            margin: 0;
            padding: 0 var(--boxel-sp-2xs);
            border: 0;
            border-radius: inherit;
            background: transparent;
            color: inherit;
            font: inherit;
            font-size: max(16px, 1em);
          }
          .pretui-time-native:focus-visible {
            outline: 2px solid var(--ring);
            outline-offset: 1px;
          }
        }
      }
    </style>
  </template>
}

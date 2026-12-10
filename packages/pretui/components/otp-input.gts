// Pretui — OtpInput: fixed-length code entry, one character per segment.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
import { schedule } from '@ember/runloop';
import { modifier } from 'ember-modifier';
import { rovingTabindex } from '../focus';

// Transcribed from wa-otp-input: one-time passcodes, PINs, and other
// fixed-length codes, one character per segment — auto-advance on entry,
// Backspace splices and steps back, paste distributes across segments,
// masked entry for sensitive codes. WA renders ONE hidden input with a
// synthetic caret over CSS segments; this cut re-bases on N real single-char
// inputs dressed like the Pretui Input (field face, hairline, focus ring),
// which keeps focus handling native and needs no document listeners.
// Kept from WA: dense value model (splices shift, no holes), character-class
// filter (@type numeric/alpha/alphanumeric), overlay paste from the active
// segment, arrow-key movement, autocomplete='one-time-code'.
// Dropped (wave-0, documented): format strings with literal separators,
// form association + autosubmit, case transform, with-mask hint glyphs,
// readonly, and the wa-complete/wa-clear events (watch for
// value.length === @length in @onValueChange instead).
// A11y per Spectrum's segmented-input notes: role='group' with a group
// label, plus a per-digit label ('Digit N of L') on every segment.
// Backspace on the empty fill-edge segment splices the previous character;
// Home/End reach the first segment and the fill edge; the focus ring is a
// --ring outline, so it survives forced-colors; and completion is never
// conveyed by edge color alone — a polite live region says so.

export type OtpInputType = 'numeric' | 'alpha' | 'alphanumeric';

export interface OtpInputSignature {
  Args: {
    /** number of character segments — 6 by default */
    length?: number;
    value?: string;
    defaultValue?: string;
    /** allowed character class — 'numeric' by default (WA semantic) */
    type?: OtpInputType;
    /** render entered characters as password dots */
    masked?: boolean;
    disabled?: boolean;
    /** group label announced by assistive tech — 'One-time code' default */
    label?: string;
    /** receives the joined string (dense — no holes) on every edit */
    onValueChange?: (value: string) => void;
  };
  Element: HTMLDivElement;
}

interface OtpSegment {
  index: number;
  char: string;
  ariaLabel: string;
  first: boolean;
}

export class OtpInput extends Component<OtpInputSignature> {
  @tracked internal = this.args.defaultValue ?? '';

  get length() {
    return this.args.length ?? 6;
  }
  get type(): OtpInputType {
    return this.args.type ?? 'numeric';
  }
  get current() {
    return this.filter(this.args.value ?? this.internal).slice(0, this.length);
  }
  get complete() {
    return this.current.length === this.length;
  }
  get label() {
    return this.args.label ?? 'One-time code';
  }
  get inputType() {
    return this.args.masked ? 'password' : 'text';
  }
  get inputMode() {
    return this.type === 'numeric' ? 'numeric' : 'text';
  }
  // Law 6 / a11y: `data-complete` paints a success-tinted edge, which is
  // information carried by color alone. The polite live region is the text
  // affordance beside it — it says the word once the last slot lands.
  get statusText() {
    return this.complete ? `${this.label} complete` : '';
  }
  // The slot the next character lands in.
  get fillEdge() {
    return Math.min(this.current.length, this.length - 1);
  }
  // Roving tabindex: the Tab stop follows focus inside the group and rests on
  // the fill edge once focus leaves it.
  // Kept out of `segments`, so a focus move updates only tabindex and doesn't
  // re-render every slot's value.
  @tracked private focusedIndex: number | null = null;
  isStop = (index: number) =>
    index === Math.min(this.focusedIndex ?? this.fillEdge, this.length - 1);
  get segments(): OtpSegment[] {
    let value = this.current;
    return Array.from({ length: this.length }, (_v, i) => ({
      index: i,
      char: value[i] ?? '',
      ariaLabel: `Digit ${i + 1} of ${this.length}`,
      first: i === 0,
    }));
  }

  private filter(raw: string): string {
    if (this.type === 'numeric') return raw.replace(/\D/g, '');
    if (this.type === 'alpha') return raw.replace(/[^a-zA-Z]/g, '');
    return raw.replace(/[^a-zA-Z0-9]/g, '');
  }
  // Overlay-write `chars` starting at `pos`, clamped to the fill edge so a
  // write past the value (after a controlled reset, say) appends instead of
  // leaving a hole — WA's paste overlay generalized to every write path.
  private writeAt(pos: number, chars: string): { next: string; caret: number } {
    let cur = this.current;
    let p = Math.min(pos, cur.length);
    let slots = cur.split('');
    for (let i = 0; i < chars.length && p + i < this.length; i++) {
      slots[p + i] = chars[i] as string;
    }
    return {
      next: slots.join('').slice(0, this.length),
      caret: Math.min(p + chars.length, this.length - 1),
    };
  }
  private commit(next: string) {
    if (this.args.value === undefined) {
      this.internal = next;
    }
    this.args.onValueChange?.(next);
  }
  // A controlled @value left as it was declines the edit. Case is ignored, so
  // a parent that uppercases accepts a lowercase retype of the same character.
  private declined(prev: string, next: string) {
    return (
      this.current === prev &&
      this.current.toLowerCase() !== next.toLowerCase()
    );
  }
  private segmentEls: (HTMLInputElement | undefined)[] = [];

  registerSegment = modifier((el: HTMLInputElement, [index]: [number]) => {
    this.segmentEls[index] = el;
    return () => {
      if (this.segmentEls[index] === el) {
        this.segmentEls[index] = undefined;
      }
    };
  });

  private focusSegment(index: number) {
    let el = this.segmentEls[index];
    if (!el) return;
    this.focusedIndex = index;
    el.focus();
    // An edit leaves the slot's caret collapsed and maxlength then blocks the
    // next key, so select again after the render, unless focus has moved on
    // (select() would pull it back).
    schedule('afterRender', () => {
      if ((el.getRootNode() as Document | ShadowRoot).activeElement === el) {
        el.select();
      }
    });
  }

  handleFocus = (index: number, ev: Event) => {
    // A slot past the fill edge would write elsewhere, so focus goes where the
    // next character lands.
    if (index > this.fillEdge) {
      this.focusSegment(this.fillEdge);
      return;
    }
    this.focusedIndex = index;
    // Select the segment's character so typing replaces it (WA caret model).
    (ev.target as HTMLInputElement).select();
  };
  handleFocusOut = (ev: Event) => {
    let group = ev.currentTarget as HTMLElement;
    if (!group.contains((ev as FocusEvent).relatedTarget as Node | null)) {
      this.focusedIndex = null;
    }
  };
  handleInput = (index: number, ev: Event) => {
    let input = ev.target as HTMLInputElement;
    let filtered = this.filter(input.value);
    let advanceTo: number | undefined;
    if (filtered) {
      // A multi-char burst (browser OTP autofill into the first input)
      // distributes like a paste; a single keystroke writes one slot.
      let chars = filtered.length > 1 ? filtered : filtered.slice(-1);
      let prev = this.current;
      let { next, caret } = this.writeAt(index, chars);
      this.commit(next);
      // a caret past a value the parent shortened is redirected in handleFocus
      if (!this.declined(prev, next)) advanceTo = caret;
    }
    // the kept value, which a rejected character or a declined edit leaves
    input.value = this.current[index] ?? '';
    if (advanceTo !== undefined) {
      this.focusSegment(advanceTo);
    } else if (
      (input.getRootNode() as Document | ShadowRoot).activeElement === input
    ) {
      // stay on the slot, its character selected so the next key replaces it
      input.select();
    }
  };
  handleKeyDown = (index: number, ev: Event) => {
    let e = ev as KeyboardEvent;
    let cur = this.current;
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (index < cur.length) {
        // filled slot — splice it out, caret walks back
        this.commit(cur.slice(0, index) + cur.slice(index + 1));
        this.focusSegment(Math.max(index - 1, 0));
      } else if (index > 0) {
        // empty slot at the fill edge — Backspace eats the character
        // BEFORE the caret (one press, not two)
        this.commit(cur.slice(0, index - 1) + cur.slice(index));
        this.focusSegment(index - 1);
      }
    } else if (e.key === 'Delete') {
      e.preventDefault();
      if (index < cur.length) {
        this.commit(cur.slice(0, index) + cur.slice(index + 1));
        this.focusSegment(index);
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.focusSegment(Math.max(index - 1, 0));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      // never left of the focused slot, which a controlled reset can leave past the fill edge
      this.focusSegment(Math.min(index + 1, Math.max(index, this.fillEdge)));
    } else if (e.key === 'Home') {
      e.preventDefault();
      this.focusSegment(0);
    } else if (e.key === 'End') {
      // the fill edge, not the last slot — where the next character lands
      e.preventDefault();
      this.focusSegment(this.fillEdge);
    }
  };
  handlePaste = (index: number, ev: Event) => {
    let e = ev as ClipboardEvent;
    e.preventDefault();
    let filtered = this.filter(e.clipboardData?.getData('text/plain') ?? '');
    if (!filtered) return;
    let prev = this.current;
    let { next, caret } = this.writeAt(index, filtered);
    this.commit(next);
    if (!this.declined(prev, next)) this.focusSegment(caret);
  };

  <template>
    <div
      class='pretui-otp'
      role='group'
      aria-label={{this.label}}
      data-complete={{if this.complete 'true'}}
      data-masked={{if @masked 'true'}}
      data-disabled={{if @disabled 'true'}}
      {{on 'focusout' this.handleFocusOut}}
      data-test-pretui-otp-input
      ...attributes
    >
      {{! segments are rebuilt on every recompute; keying by index keeps each input, and its focus, across commits }}
      {{#each this.segments key='index' as |s|}}
        <input
          class='pretui-otp-seg'
          type={{this.inputType}}
          inputmode={{this.inputMode}}
          maxlength='1'
          autocomplete={{if s.first 'one-time-code' 'off'}}
          autocapitalize='none'
          autocorrect='off'
          spellcheck='false'
          aria-label={{s.ariaLabel}}
          value={{s.char}}
          disabled={{@disabled}}
          {{on 'focus' (fn this.handleFocus s.index)}}
          {{on 'input' (fn this.handleInput s.index)}}
          {{on 'keydown' (fn this.handleKeyDown s.index)}}
          {{on 'paste' (fn this.handlePaste s.index)}}
          {{rovingTabindex (this.isStop s.index)}}
          {{this.registerSegment s.index}}
          data-test-pretui-otp-segment
        />
      {{/each}}
      <span class='pretui-vh' role='status'>{{this.statusText}}</span>
    </div>
    <style scoped>
      @layer PretComponent {
        .pretui-otp {
          display: inline-flex;
          gap: var(--pretui-otp-gap, 6px);
        }
        /* each segment wears the Pretui Input dress: field face, 1px --input
           edge, a radius a step under --radius, and the 2px --ring focus ring */
        .pretui-otp-seg {
          box-sizing: border-box;
          width: var(--pretui-otp-size, var(--control-h, 28px));
          height: var(--pretui-otp-size, var(--control-h, 28px));
          padding: 0;
          border: 1px solid var(--input);
          border-radius: calc(var(--radius) - 0.125rem);
          text-align: center;
          font-family: inherit;
          font-size: var(--text-ui-md, 12.5px);
          letter-spacing: var(--track-ui, 0.01em);
          font-variant-numeric: tabular-nums;
          color: var(--foreground);
          background: var(--field, var(--boxel-light));
          caret-color: transparent;
        }
        /* the ring is an outline laid over the 1px edge, as on the other
           fields, so it also shows under forced colors */
        .pretui-otp-seg:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: -1px;
        }
        .pretui-otp-seg::selection {
          background: color-mix(in oklch, var(--ring) 25%, transparent);
        }
        .pretui-otp-seg:disabled {
          opacity: 0.45;
        }
        .pretui-otp[data-complete] .pretui-otp-seg {
          border-color: color-mix(in oklch, var(--success) 55%, var(--input));
        }
        .pretui-vh {
          position: absolute;
          width: 1px;
          height: 1px;
          margin: -1px;
          padding: 0;
          overflow: hidden;
          clip: rect(0 0 0 0);
          clip-path: inset(50%);
          white-space: nowrap;
          border: 0;
        }
      }
    </style>
  </template>
}

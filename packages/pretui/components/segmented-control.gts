// Pretui — SegmentedControl: compact view switcher. The active card is a
// SlidingHighlight pill, not the segment's own background.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
import { guidFor } from '@ember/object/internals';
import type { ComponentLike } from '@glint/template';
import { slidingHighlight, SlidingHighlight } from './sliding-highlight';
import { emit, firstDefined } from '../pretui-primitives';

export interface SegmentOption {
  value: string;
  label: string;
  /** shown before the label; @display 'selected-text' and 'icon' need it */
  icon?: ComponentLike<{ Element: SVGSVGElement }>;
  /** dimmed, skipped by the arrow keys unless the owner selects it, and
   * never selected by the reader */
  disabled?: boolean;
}

export const SEGMENTED_DISPLAYS = ['text', 'selected-text', 'icon'] as const;
export type SegmentedDisplay = (typeof SEGMENTED_DISPLAYS)[number];

export interface SegmentedControlSignature {
  Args: {
    options?: SegmentOption[];
    /** alias — the canonical flat-collection noun */
    items?: SegmentOption[];
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
    /** alias — the HTML/Mantine/Ant notify name */
    onChange?: (value: string) => void;
    /** Accessible name for the group. A radiogroup with no name announces
     * as an unnamed group; supply this whenever no visible heading precedes
     * the control. */
    label?: string;
    disabled?: boolean;
    /** how much each segment shows: 'text' (default) every label, with its
     * icon if it has one; 'selected-text' the label on the selected segment
     * only; 'icon' icons only. A hidden label still names its radio. */
    display?: SegmentedDisplay;
  };
  Element: HTMLDivElement;
}

// The active segment's card face is one <SlidingHighlight @variant='pill' />
// that slides between segments, driven by the slidingHighlight modifier on
// the rail; it reads each label's data-state='active'.
//
// A radiogroup, not a tablist: a segmented control picks a value, not a
// panel. Native radios sharing a name give the APG radio contract (one tab
// stop, arrows move and select, checked state, form participation) with no
// keyboard code here; each radio is visually hidden and its label is the face.
//
// A disabled option's radio is natively disabled, so the browser skips it
// with the arrows and ignores a click on it. The one exception is a disabled
// option that is the selection, which only the owner can make: its radio is
// checked and aria-disabled instead, so a screen reader hears what is
// selected and Tab still lands on it. Safari keeps Tab out of a group whose
// checked radio is natively disabled.
export class SegmentedControl extends Component<SegmentedControlSignature> {
  name = `${guidFor(this)}-seg`;
  get options(): SegmentOption[] {
    return firstDefined(this.args.options, this.args.items) ?? [];
  }
  @tracked internal =
    this.args.defaultValue ??
    (this.options.find((option) => !option.disabled) ?? this.options[0])
      ?.value;
  get value() {
    return this.args.value ?? this.internal;
  }
  pick = (option: SegmentOption, event: Event) => {
    if (this.args.value === undefined) {
      this.internal = option.value;
    }
    emit([this.args.onValueChange, this.args.onChange], option.value);
    // controlled: move the radio back unless the owner took the new value
    if (this.args.value !== undefined && this.args.value !== option.value) {
      this.restore(event);
    }
  };
  // The browser checks a radio before `change` arrives, so a pick that does
  // not stand is undone here. The radios are found inside this control, so
  // the lookup holds in a shadow root or another document too.
  private restore(event: Event) {
    let group = (event.target as HTMLElement).closest('[data-pretui-seg]');
    // forEach, not for…of: a consumer whose TypeScript lib lacks
    // dom.iterable type-checks this file too, and can't iterate a NodeList.
    group
      ?.querySelectorAll<HTMLInputElement>('[data-pretui-seg-radio]')
      .forEach((radio) => {
        radio.checked = radio.value === this.value;
      });
  }
  isActive = (option: SegmentOption) => this.value === option.value;
  isDisabled = (option: SegmentOption) =>
    Boolean(
      this.args.disabled || (option.disabled && !this.isActive(option)),
    );
  // @disabled already disables every radio natively
  isUnavailable = (option: SegmentOption) =>
    Boolean(option.disabled) && this.isActive(option) && !this.args.disabled;
  // an option without an icon always shows its label
  hidesText = (option: SegmentOption) => {
    let display = this.args.display;
    return (
      option.icon !== undefined &&
      (display === 'icon' ||
        (display === 'selected-text' && !this.isActive(option)))
    );
  };
  <template>
    <div
      class='pretui-seg'
      role='radiogroup'
      aria-label={{@label}}
      data-pretui-seg
      {{slidingHighlight}}
      data-test-pretui-segmented
      ...attributes
    >
      <SlidingHighlight @variant='pill' />
      {{#each this.options as |option|}}
        <label
          class='pretui-seg-item'
          data-state={{if (this.isActive option) 'active'}}
          title={{if (this.hidesText option) option.label}}
        >
          <input
            type='radio'
            class='pretui-seg-input'
            name={{this.name}}
            value={{option.value}}
            checked={{this.isActive option}}
            disabled={{this.isDisabled option}}
            aria-disabled={{if (this.isUnavailable option) 'true'}}
            data-pretui-seg-radio
            {{on 'change' (fn this.pick option)}}
            data-test-pretui-segmented-option={{option.value}}
          />
          {{#if option.icon}}
            <option.icon
              class='pretui-seg-icon'
              width='1em'
              height='1em'
              aria-hidden='true'
            />
          {{/if}}
          <span
            class='pretui-seg-text'
            data-text={{option.label}}
            data-hidden={{if (this.hidesText option) 'true'}}
          >{{option.label}}</span>
        </label>
      {{/each}}
    </div>
    <style scoped>
      @layer PretComponent {
        .pretui-seg {
          /* the rail's gap, padding and radius offset move together, so the
             pill's corner stays concentric with the rail's */
          --pretui-seg-inset: var(--boxel-sp-6xs);
          /* the active label's weight; the hidden copy below must match it */
          --pretui-seg-active-weight: 600;
          /* Button's corner, shared by the segments and the pill; the rail
             adds the inset so the pill's corner stays concentric */
          --pretui-seg-radius: calc(var(--radius) - 0.125rem);
          --pretui-highlight-radius: var(--pretui-seg-radius);

          position: relative;
          display: inline-flex;
          gap: var(--pretui-seg-inset);
          padding: var(--pretui-seg-inset);
          background-color: var(--inset);
          color: var(--foreground);
          border-radius: calc(
            var(--pretui-seg-radius) + var(--pretui-seg-inset)
          );
          box-shadow: 0 0 0 1px var(--border);
        }
        /* only when no radio can take focus; a focused aria-disabled
           selection keeps its ring undimmed */
        .pretui-seg:not(:has(.pretui-seg-input:enabled)) {
          opacity: var(--boxel-disabled-opacity);
        }
        .pretui-seg-item {
          /* above the pill, which is a sibling, not the label's background;
             raised is the kit's in-component stacking tier */
          position: relative;
          z-index: var(--pretui-z-raised, 1);
          display: inline-flex;
          align-items: center;
          /* --pretui-seg-h: opt-in knob for the whole control; a segment is
             that less the inset on both sides */
          height: calc(
            var(
              --pretui-row-h,
              var(--pretui-seg-h, calc(1.5rem + 2 * var(--pretui-seg-inset)))
            ) -
              2 * var(--pretui-seg-inset)
          );
          /* --pretui-seg-px: opt-in knob for a segment's side padding */
          padding: 0 var(--pretui-seg-px, var(--boxel-sp-sm));
          border-radius: var(--pretui-seg-radius);
          font-size: var(--boxel-ui-label-font-size);
          font-weight: var(--boxel-ui-label-font-weight);
          line-height: var(--boxel-ui-label-line-height);
          letter-spacing: var(--boxel-ui-label-letter-spacing);
          color: var(--muted-foreground);
          cursor: pointer;
          white-space: nowrap;
          /* the ink shift keeps the pill's timing, so the two read as one move */
          transition: color 180ms cubic-bezier(0.23, 1, 0.32, 1);
        }
        .pretui-seg-item:has(
            .pretui-seg-input:is(:disabled, [aria-disabled='true'])
          ) {
          cursor: default;
        }
        /* only while the rail itself isn't dimmed, so nothing dims twice.
           The icon and text dim rather than the label, so the focus ring of
           an aria-disabled selection stays undimmed. */
        .pretui-seg:has(.pretui-seg-input:enabled)
          .pretui-seg-item:has(
            .pretui-seg-input:is(:disabled, [aria-disabled='true'])
          )
          > :is(.pretui-seg-icon, .pretui-seg-text) {
          opacity: var(--boxel-disabled-opacity);
        }
        /* the radio carries the semantics and the keyboard; the label carries
           the look. Kept 1px rather than display:none so it stays focusable
           and the focus ring below has something to follow. */
        .pretui-seg-input {
          position: absolute;
          width: 1px;
          height: 1px;
          margin: 0;
          opacity: 0;
          pointer-events: none;
        }
        /* the radio is visually hidden, so its label shows the focus */
        .pretui-seg-item:has(.pretui-seg-input:focus-visible) {
          outline: 2px solid var(--ring);
        }
        /* the label sits on the pill's --card face */
        .pretui-seg-item[data-state='active'] {
          color: var(--pretui-seg-active-ink, var(--card-foreground));
          font-weight: var(--pretui-seg-active-weight);
        }
        /* a hidden bold copy under the label holds every segment at its bold
           width, so selecting one never shifts its neighbors or the pill */
        .pretui-seg-text {
          display: inline-grid;
        }
        .pretui-seg-icon {
          flex: none;
        }
        .pretui-seg-icon + .pretui-seg-text:not([data-hidden]) {
          margin-inline-start: var(--boxel-sp-4xs);
        }
        /* hidden from sight, still the radio's name */
        .pretui-seg-text[data-hidden] {
          position: absolute;
          width: 1px;
          height: 1px;
          overflow: hidden;
          clip-path: inset(50%);
          white-space: nowrap;
        }
        .pretui-seg-item:has(.pretui-seg-text[data-hidden]) {
          padding: 0 var(--boxel-sp-xs);
        }
        .pretui-seg-text::after {
          content: attr(data-text);
          height: 0;
          overflow: hidden;
          visibility: hidden;
          font-weight: var(--pretui-seg-active-weight);
        }
        /* coarse pointers get a real hit target without moving the fine one;
           a control sized by its knobs or a LayoutControl row keeps that size */
        @media (any-pointer: coarse) {
          .pretui-seg-item {
            height: calc(
              var(
                  --pretui-row-h,
                  var(
                    --pretui-seg-h,
                    calc(2.125rem + 2 * var(--pretui-seg-inset))
                  )
                ) - 2 * var(--pretui-seg-inset)
            );
            padding: 0 var(--pretui-seg-px, var(--boxel-sp));
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .pretui-seg-item {
            transition: none;
          }
        }
      }
    </style>
  </template>
}

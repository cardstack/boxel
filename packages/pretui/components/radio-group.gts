// Pretui — RadioGroup: one-of-N native radios sharing a generated name.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
import { guidFor } from '@ember/object/internals';
import { emit, firstDefined, restoreRadios } from '../pretui-primitives';

export interface RadioOption {
  value: string;
  label: string;
  /** a line under the label saying what the choice means */
  description?: string;
  disabled?: boolean;
}

export type RadioGroupOrientation = 'vertical' | 'horizontal';
export type RadioGroupVariant = 'plain' | 'outlined';
export type RadioGroupSize = 's' | 'm';

export interface RadioGroupSignature {
  Args: {
    options?: RadioOption[];
    /** alias — the canonical flat-collection noun */
    items?: RadioOption[];
    value?: string;
    defaultValue?: string;
    disabled?: boolean;
    /** the group's accessible name when no label element points at it */
    label?: string;
    /** the form field the radios submit under; a generated name groups them otherwise */
    name?: string;
    /** `vertical` (default) stacks the options; `horizontal` sets them in a row that wraps */
    orientation?: RadioGroupOrientation;
    /** `plain` (default) is the radio and its label; `outlined` draws a border around each option, `--primary` on the chosen one */
    variant?: RadioGroupVariant;
    /** the text and padding of `outlined` options: `m` (default), or `s` for a compact set */
    size?: RadioGroupSize;
    /** native required: the form won't submit until an option is chosen */
    required?: boolean;
    /** marks the group as failing, read as aria-invalid */
    invalid?: boolean;
    onValueChange?: (value: string) => void;
    /** aliases */
    onChange?: (value: string) => void;
    isDisabled?: boolean;
    /** alias of @required */
    isRequired?: boolean;
    /** alias — React Aria / Base UI spelling of @invalid */
    isInvalid?: boolean;
  };
  Element: HTMLDivElement;
}

// A disabled option's radio is natively disabled, so the browser skips it
// with the arrows and ignores a click on it. The one exception is a disabled
// option that is the selection, which only the owner can make: its radio is
// checked and aria-disabled instead, so a screen reader hears what is
// selected and Tab still lands on it. Safari keeps Tab out of a group whose
// checked radio is natively disabled. `pick` ignores a disabled option, so
// clicking it or pressing Space on it changes nothing.
export class RadioGroup extends Component<RadioGroupSignature> {
  @tracked internal = this.args.defaultValue;
  generatedName = `${guidFor(this)}-rg`;
  get name() {
    return this.args.name ?? this.generatedName;
  }
  get options(): RadioOption[] {
    return firstDefined(this.args.options, this.args.items) ?? [];
  }
  get groupDisabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled) ?? false;
  }
  get orientation(): RadioGroupOrientation {
    return this.args.orientation ?? 'vertical';
  }
  get variant(): RadioGroupVariant {
    return this.args.variant ?? 'plain';
  }
  get size(): RadioGroupSize {
    return this.args.size ?? 'm';
  }
  get required() {
    return firstDefined(this.args.required, this.args.isRequired) ?? false;
  }
  get invalid() {
    return firstDefined(this.args.invalid, this.args.isInvalid) ?? false;
  }
  get value() {
    return this.args.value ?? this.internal;
  }
  pick = (option: RadioOption, event: Event) => {
    // a form reset can uncheck the aria-disabled selection, so clicking it
    // fires `change` again
    if (option.disabled) {
      return;
    }
    if (this.args.value === undefined) {
      this.internal = option.value;
    }
    emit([this.args.onValueChange, this.args.onChange], option.value);
    // controlled: move the radio back unless the owner took the new value
    if (this.args.value !== undefined && this.args.value !== option.value) {
      restoreRadios(event, this.value);
    }
  };
  isOn = (option: RadioOption) => this.value === option.value;
  isDisabled = (option: RadioOption) =>
    Boolean(this.groupDisabled || (option.disabled && !this.isOn(option)));
  // @disabled already disables every radio natively
  isUnavailable = (option: RadioOption) =>
    Boolean(option.disabled) && this.isOn(option) && !this.groupDisabled;
  <template>
    {{! data-pretui-radios comes last so a caller can't replace it; restoreRadios needs it }}
    <div
      role='radiogroup'
      class='pretui-radiogroup'
      aria-label={{@label}}
      aria-orientation={{this.orientation}}
      aria-required={{if this.required 'true'}}
      aria-invalid={{if this.invalid 'true'}}
      data-orientation={{this.orientation}}
      data-variant={{this.variant}}
      data-size={{this.size}}
      data-test-pretui-radio-group
      ...attributes
      data-pretui-radios
    >
      {{#each this.options key='value' as |option|}}
        <label
          class='pretui-choice'
          data-test-pretui-radio-option={{option.value}}
        >
          <input
            type='radio'
            class='pretui-radio'
            name={{this.name}}
            value={{option.value}}
            checked={{this.isOn option}}
            disabled={{this.isDisabled option}}
            required={{this.required}}
            aria-disabled={{if (this.isUnavailable option) 'true'}}
            {{on 'change' (fn this.pick option)}}
          />
          <span class='pretui-radio-text'>
            <span>{{option.label}}</span>
            {{#if option.description}}
              <span
                class='pretui-radio-description'
                data-test-pretui-radio-description
              >{{option.description}}</span>
            {{/if}}
          </span>
        </label>
      {{/each}}
    </div>
    <style scoped>
      @layer PretComponent {
        .pretui-radiogroup {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp-xs);
        }
        .pretui-radiogroup[data-orientation='horizontal'] {
          flex-flow: row wrap;
          gap: var(--boxel-sp-sm) var(--boxel-sp-xl);
        }
        .pretui-choice {
          --_choice-bleed: 0.25rem;

          display: flex;
          align-items: flex-start;
          gap: 0.5rem;
          /* as wide as its content, so the focus ring fits it; the padding
             keeps the ring off the circle and the text, and the margin puts
             the circle back on the group's edge */
          align-self: flex-start;
          /* the same, for a caller that lays the group out as a grid */
          justify-self: start;
          /* the negative margin takes the bleed off the width of a parent
             that shrinks to fit, so it is added back or the label wraps */
          max-inline-size: calc(100% + var(--_choice-bleed));
          padding-inline: var(--_choice-bleed);
          margin-inline-start: calc(-1 * var(--_choice-bleed));
          border-radius: var(--boxel-border-radius-sm);
          font-size: var(--pretui-size-m, var(--boxel-font-size-xs));
          cursor: pointer;
        }
        .pretui-radio {
          --_radio-size: 0.9375rem;
          --_edge: var(--pretui-control-border, var(--muted-foreground));

          appearance: none;
          width: var(--_radio-size);
          height: var(--_radio-size);
          /* centered on the label's first line; an input has its own font,
             so it takes the label's for 1lh to match */
          font: inherit;
          margin: calc((1lh - var(--_radio-size)) / 2) 0 0;
          border-radius: 50%;
          background-color: var(--pretui-control-rest, transparent);
          box-shadow: 0 0 0 1px
            var(--_hover-edge, var(--_edge));
          transition: box-shadow var(--boxel-transition);
          cursor: pointer;
          flex: none;
        }
        .pretui-radio:checked {
          background-color: var(
            --_invalid-edge,
            var(--pretui-radio-checked-fill, var(--primary))
          );
          /* the dot is painted in the disc's own box, since a separate element
             can round to a different pixel and sit off center */
          background-image: radial-gradient(
            circle,
            var(--card) 0.1875rem,
            transparent calc(0.1875rem + 1px)
          );
          box-shadow: 0 0 0 1px
              var(
                --_hover-edge,
                var(
                  --pretui-control-checked-border,
                  color-mix(in oklch, var(--primary) 70%, var(--border))
                )
              ),
            var(--pretui-edge-highlight, inset 0 1px 0 rgb(255 255 255 / 0.14));
        }
        /* --primary can disappear into a tint, so on a tinted surface the
           chosen option is --foreground instead. The surface declares
           --pretui-surface: tinted, as Alert does. */
        @container style(--pretui-surface: tinted) {
          .pretui-radio,
          .pretui-radio:checked {
            --_edge: var(--foreground);

            box-shadow:
              0 0 0 1px var(--_edge),
              inset 0 0 0 0.5px var(--_edge);
          }
          .pretui-radio:checked {
            background-color: var(--_invalid-edge, var(--_edge));
          }
        }
        /* on a dark tint --input disappears and --foreground is glaring, so an
           unchosen option's edges are gray */
        @container style(--pretui-surface: tinted) and style(--boxel-color-scheme: dark) {
          .pretui-choice {
            --_rest-edge: color-mix(
              in oklab,
              var(--foreground) 35%,
              var(--muted-foreground)
            );
          }
          .pretui-radio:not(:checked) {
            --_edge: var(--_rest-edge);

            box-shadow: 0 0 0 1px var(--_hover-edge, var(--_edge));
          }
        }
        /* 30% is too faint a change on a dark surface; an error edge keeps it,
           to stay red */
        @container style(--boxel-color-scheme: dark) {
          .pretui-radiogroup:not([aria-invalid='true']) {
            --_hover-strength: 100%;
          }
        }
        /* Input's hover edge: toward --foreground, also from the error color */
        @media (hover: hover) {
          .pretui-choice:hover
            .pretui-radio:not(:checked, :disabled, [aria-disabled='true']),
          .pretui-radiogroup[data-variant='plain']
            .pretui-choice:hover
            .pretui-radio:not(:disabled, [aria-disabled='true']) {
            --_hover-edge: color-mix(
              in oklch,
              var(--foreground) var(--_hover-strength, 30%),
              var(--_invalid-edge, var(--_edge))
            );
          }
        }
        /* the error color, also for an aria-invalid passed as an attribute; a
           disabled option can't be fixed, so it shows none */
        .pretui-radiogroup[aria-invalid='true']
          .pretui-choice:not(:has(.pretui-radio:is(:disabled, [aria-disabled='true']))) {
          --_invalid-edge: var(--destructive-ink);
        }
        /* the dark scheme's --destructive-ink is pale, so --destructive
           reddens it */
        @container style(--boxel-color-scheme: dark) {
          .pretui-radiogroup[aria-invalid='true']
            .pretui-choice:not(:has(.pretui-radio:is(:disabled, [aria-disabled='true']))) {
            --_invalid-edge: color-mix(
              in oklch,
              var(--destructive),
              var(--destructive-ink)
            );
          }
        }
        /* that red is too close to a dark tint, so the pale ink stays there */
        @container style(--pretui-surface: tinted) and style(--boxel-color-scheme: dark) {
          .pretui-radiogroup[aria-invalid='true']
            .pretui-choice:not(:has(.pretui-radio:is(:disabled, [aria-disabled='true']))) {
            --_invalid-edge: var(--destructive-ink);
          }
        }
        /* the edge's second pixel goes inward, so the radio keeps its size */
        .pretui-radiogroup[aria-invalid='true']
          .pretui-radio:not(:disabled, [aria-disabled='true']) {
          box-shadow:
            0 0 0 1px var(--_hover-edge, var(--_invalid-edge)),
            inset 0 0 0 1px var(--_hover-edge, var(--_invalid-edge));
        }
        .pretui-choice:has(.pretui-radio:is(:disabled, [aria-disabled='true'])) {
          --_edge-strength: calc(var(--boxel-disabled-opacity) * 100%);

          cursor: default;
        }
        /* the contents dim rather than the option, so the focus ring of an
           aria-disabled selection keeps focus-indicator contrast */
        .pretui-choice:has(.pretui-radio:is(:disabled, [aria-disabled='true']))
          > * {
          opacity: var(--boxel-disabled-opacity);
          cursor: default;
        }
        .pretui-radio:focus-visible {
          outline: none;
        }
        .pretui-choice:has(.pretui-radio:focus-visible) {
          outline: 2px solid var(--ring);
          outline-offset: 2px;
        }
        .pretui-radio-text {
          display: grid;
          grid-template-columns: minmax(0, 1fr);
          gap: 0.125rem;
          min-inline-size: 0;
          overflow-wrap: break-word;
        }
        .pretui-radio-description {
          font-size: var(--boxel-font-size-xs);
          color: var(--muted-foreground);
        }
        /* muted text can be too faint on a dark tint */
        @container style(--pretui-surface: tinted) and style(--boxel-color-scheme: dark) {
          .pretui-radio-description {
            color: var(--foreground);
          }
        }
        .pretui-radiogroup[data-variant='outlined'][data-orientation='horizontal'] {
          gap: var(--boxel-sp);
        }
        .pretui-radiogroup[data-variant='outlined'] .pretui-choice {
          --_choice-bleed: 0rem;

          align-self: stretch;
          justify-self: stretch;
          gap: 1em;
          padding: 1em;
          font-size: var(--boxel-font-size-sm);
          border: 1px solid
            color-mix(
              in srgb,
              var(--_rest-edge, var(--input)) var(--_edge-strength, 100%),
              transparent
            );
          border-radius: var(--boxel-border-radius);
          transition:
            border-color var(--boxel-transition),
            box-shadow var(--boxel-transition);
        }
        .pretui-radiogroup[data-variant='outlined'][data-size='s']
          .pretui-choice {
          gap: 0.5rem;
          padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
          font-size: var(--boxel-font-size-xs);
        }
        @media (hover: hover) {
          .pretui-radiogroup[data-variant='outlined']
            .pretui-choice:hover:has(
              .pretui-radio:not(:checked, :disabled, [aria-disabled='true'])
            ) {
            border-color: color-mix(
              in oklch,
              var(--foreground) var(--_hover-strength, 30%),
              var(--_rest-edge, var(--input))
            );
          }
        }
        .pretui-radiogroup[data-variant='outlined']
          .pretui-choice:has(
            .pretui-radio:checked:not(:disabled, [aria-disabled='true'])
          ) {
          --_chosen-edge: var(
            --_invalid-edge,
            var(--pretui-choice-card-tone, var(--primary))
          );

          border-color: var(--_chosen-edge);
          /* the second pixel goes outward, so choosing doesn't shift the text */
          box-shadow: 0 0 0 1px var(--_chosen-edge);
        }
        @container style(--pretui-surface: tinted) {
          .pretui-radiogroup[data-variant='outlined']
            .pretui-choice:has(
              .pretui-radio:checked:not(:disabled, [aria-disabled='true'])
            ) {
            --_chosen-edge: var(--_invalid-edge, var(--foreground));
          }
        }
        /* clear of the chosen option's second pixel */
        .pretui-radiogroup[data-variant='outlined']
          .pretui-choice:has(.pretui-radio:focus-visible) {
          outline-offset: 3px;
        }
        /* forced colors drop the painted face, so the platform's radio,
           drawn in the system colors, stands in there */
        @media (forced-colors: active) {
          .pretui-radio {
            appearance: auto;
          }
        }
      }
    </style>
  </template>
}


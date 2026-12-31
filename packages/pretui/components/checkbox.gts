// Checkbox: a native binary choice in Pretui cloth.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { emit, firstDefined } from '../pretui-primitives';

export interface CheckboxSignature {
  Args: {
    label?: string;
    /** the input's id, so a Field's label points at it */
    controlId?: string;
    checked?: boolean;
    defaultChecked?: boolean;
    disabled?: boolean;
    /** native required: the form won't submit while the box is unticked */
    required?: boolean;
    /** marks the box as failing, read as aria-invalid */
    invalid?: boolean;
    /** the "some of them" state of a select-all box, read as mixed. It
     *  stays until the owner clears it, even across a click. */
    indeterminate?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    /** aliases — see Switch */
    isSelected?: boolean;
    selected?: boolean;
    isDisabled?: boolean;
    /** alias of @required */
    isRequired?: boolean;
    /** alias — React Aria / Base UI spelling of @invalid */
    isInvalid?: boolean;
    /** alias — React Aria spelling of @indeterminate */
    isIndeterminate?: boolean;
    onChange?: (checked: boolean) => void;
  };
  Blocks: {
    /** the label's content, when it needs markup; wins over @label */
    default: [];
  };
  Element: HTMLInputElement;
}

export class Checkbox extends Component<CheckboxSignature> {
  @tracked internal = this.args.defaultChecked ?? false;
  get controlled() {
    return firstDefined(
      this.args.checked,
      this.args.isSelected,
      this.args.selected,
    );
  }
  get disabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled) ?? false;
  }
  get on() {
    return this.controlled ?? this.internal;
  }
  get required() {
    return firstDefined(this.args.required, this.args.isRequired) ?? false;
  }
  get invalid() {
    return firstDefined(this.args.invalid, this.args.isInvalid) ?? false;
  }
  get indeterminate() {
    return (
      firstDefined(this.args.indeterminate, this.args.isIndeterminate) ?? false
    );
  }
  handleChange = (ev: Event) => {
    let input = ev.target as HTMLInputElement;
    let next = input.checked;
    if (this.controlled === undefined) {
      this.internal = next;
    }
    emit([this.args.onCheckedChange, this.args.onChange], next);
    // a controlled parent that declines the change must not leave the box
    // toggled, and the click cleared a mixed state the owner still holds
    input.checked = this.on;
    input.indeterminate = this.indeterminate;
  };
  <template>
    {{! The label wraps the input, so a click anywhere on the row ticks it and
        the box is named whether or not text shows. Attributes go to the input,
        where aria-*, name and form attributes take effect. type comes after
        them, since the box works only as a checkbox. }}
    <label class='pretui-choice' data-test-pretui-checkbox>
      <input
        class='pretui-checkbox'
        id={{@controlId}}
        checked={{this.on}}
        indeterminate={{this.indeterminate}}
        disabled={{this.disabled}}
        required={{this.required}}
        aria-invalid={{if this.invalid 'true'}}
        {{on 'change' this.handleChange}}
        ...attributes
        type='checkbox'
      />
      {{#if (has-block)}}{{yield}}{{else if @label}}{{@label}}{{/if}}
    </label>
    <style scoped>
      @layer PretComponent {
        /* --pretui-checkbox-gap and --pretui-checkbox-align let a caller
           lay out a row whose label runs to several lines, and
           --pretui-checkbox-justify places the box in a wider row, such as
           centered in a table cell */
        .pretui-choice {
          display: flex;
          align-items: var(--pretui-checkbox-align, center);
          justify-content: var(--pretui-checkbox-justify, normal);
          gap: var(--pretui-checkbox-gap, 0.5rem);
          font-size: var(--text-ui-md, var(--boxel-font-size-xs));
          cursor: pointer;
        }
        .pretui-checkbox {
          appearance: none;
          width: 0.9375rem;
          height: 0.9375rem;
          margin: 0;
          border-radius: 0.1875rem;
          background: var(--pretui-control-rest, var(--field));
          box-shadow: 0 0 0 1px var(--pretui-control-border, var(--muted-foreground));
          cursor: pointer;
          display: inline-grid;
          place-content: center;
          flex: none;
          transition: background var(--pretui-dur-snap, 180ms)
            var(--pretui-ease-snap, ease);
        }
        @media (hover: hover) {
          .pretui-checkbox:hover:not(:checked):not(:indeterminate):not(
              :disabled
            ) {
            background: var(--pretui-control-hover, var(--hover));
          }
        }
        .pretui-checkbox:checked,
        .pretui-checkbox:indeterminate {
          background: var(--primary);
          box-shadow:
            0 0 0 1px
              var(
                --pretui-control-checked-border,
                color-mix(in oklch, var(--primary) 70%, var(--border))
              ),
            var(
              --pretui-edge-highlight,
              inset 0 1px 0 color-mix(in oklch, white 14%, transparent)
            );
        }
        /* every state holds the same empty mark box, so the box's baseline
           in a baseline row doesn't move as it is ticked; the states below
           paint it and keep its height */
        .pretui-checkbox::before {
          content: '';
          width: 0.5625rem;
          height: 0.5625rem;
        }
        .pretui-checkbox:checked::before {
          background: var(--primary-foreground);
          clip-path: polygon(
            15% 46%,
            38% 68%,
            83% 0%,
            99% 11%,
            41% 100%,
            1% 60%
          );
        }
        /* a mixed box shows a bar, whatever its checked state underneath; the
           padding keeps the mark box's height, so it sits like the others in
           a baseline row */
        .pretui-checkbox:indeterminate::before {
          box-sizing: border-box;
          width: 0.5rem;
          padding-block: 0.21875rem;
          background: var(--primary-foreground) content-box;
          clip-path: none;
        }
        /* the error edge, also for an aria-invalid passed as an attribute; a
           disabled box can't be fixed, so it shows none. Its second pixel goes
           inward, so the box keeps its size */
        .pretui-checkbox[aria-invalid='true']:not(:disabled) {
          --pretui-control-border: var(--destructive-ink);

          box-shadow:
            0 0 0 1px var(--pretui-control-border),
            inset 0 0 0 1px var(--pretui-control-border);
        }
        /* the dark scheme's --destructive-ink is pale, so --destructive
           reddens it */
        @container style(--boxel-color-scheme: dark) {
          .pretui-checkbox[aria-invalid='true']:not(:disabled) {
            --pretui-control-border: color-mix(
              in oklch,
              var(--destructive),
              var(--destructive-ink)
            );
          }
        }
        .pretui-checkbox:disabled {
          opacity: var(--boxel-disabled-opacity);
          cursor: default;
        }
        /* appearance: none discards the UA focus ring with the native look */
        .pretui-checkbox:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: 2px;
        }
        /* forced colors drop the painted edge and tick, so the platform's
           checkbox, drawn in the system colors, stands in there */
        @media (forced-colors: active) {
          .pretui-checkbox {
            appearance: auto;
          }
          .pretui-checkbox::before {
            content: none;
          }
        }
      }
    </style>
  </template>
}

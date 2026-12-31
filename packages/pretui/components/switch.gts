// Switch: immediate on/off. A checked setting, not a Toggle press.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import {
  emit,
  firstDefined,
  resolveSize,
  type PretuiSize,
  type PretuiSizeArg,
} from '../pretui-primitives';

export interface SwitchSignature {
  Args: {
    checked?: boolean;
    defaultChecked?: boolean;
    disabled?: boolean;
    controlId?: string;
    /** the switch's accessible name, read but not shown; leave it out when
     *  a <label for>, Field or aria-labelledby names it */
    label?: string;
    size?: PretuiSizeArg;
    onCheckedChange?: (checked: boolean) => void;
    /** aliases of @checked */
    isSelected?: boolean;
    selected?: boolean;
    /** alias of @disabled */
    isDisabled?: boolean;
    /** alias — the HTML notify name for a checked control */
    onChange?: (checked: boolean) => void;
  };
  Element: HTMLButtonElement;
}

export class Switch extends Component<SwitchSignature> {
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
  get size(): PretuiSize {
    return resolveSize(this.args.size);
  }
  toggle = () => {
    if (this.disabled) {
      return;
    }
    let next = !this.on;
    if (this.controlled === undefined) {
      this.internal = next;
    }
    emit([this.args.onCheckedChange, this.args.onChange], next);
  };
  // A button clicks on every Enter keydown, and a held key repeats keydown,
  // so without this a held Enter flips the switch over and over. Space
  // clicks on keyup and can't repeat.
  ignoreHeldEnter = (event: Event) => {
    if (
      event instanceof KeyboardEvent &&
      event.key === 'Enter' &&
      event.repeat
    ) {
      event.preventDefault();
    }
  };
  <template>
    <button
      id={{@controlId}}
      class='pretui-switch'
      data-size={{this.size}}
      disabled={{this.disabled}}
      {{on 'click' this.toggle}}
      {{on 'keydown' this.ignoreHeldEnter}}
      data-test-pretui-switch
      ...attributes
      {{! after the splat, so a caller can't make the switch submit a form,
        drop its role, or show or report the wrong on/off state }}
      type='button'
      role='switch'
      aria-checked={{if this.on 'true' 'false'}}
      data-state={{if this.on 'checked' 'unchecked'}}
    >{{! a span, not VisuallyHidden: a switch's children are presentational,
      and realm lint rejects any component inside one }}
      {{#if @label}}<span
          class='pretui-switch-label'
          data-test-pretui-switch-label
        >{{@label}}</span>{{/if}}<span
        class='pretui-switch-thumb'
        aria-hidden='true'
      ></span></button>
    <style scoped>
      @layer PretComponent {
        /* @size sets the font-size from the --pretui-size-* steps Button
           also reads, and the geometry is in em. At m the track is 34×20px
           with a 16px thumb. */
        .pretui-switch {
          --_h: 1.603em;
          --_w: 2.724em;
          --_pad: 0.16em;
          --_edge: inset 0 0 0 1px var(--border);
          position: relative;
          flex: none;
          box-sizing: border-box;
          width: var(--_w);
          height: var(--_h);
          border-radius: calc(var(--_h) / 2);
          background-color: var(--pretui-control-border, var(--input));
          cursor: pointer;
          border: 0;
          box-shadow: var(--_edge);
          padding: 0;
          font-size: var(--pretui-size-m, 0.78rem);
          transition: background-color var(--pretui-dur-snap, 180ms)
            var(--pretui-ease-snap, ease);
        }
        /* dark keeps a stronger edge: 70% is about the softest mix that
           stays 3:1 on --background and --card in the default theme */
        @container style(--boxel-color-scheme: dark) {
          .pretui-switch {
            --_edge: inset 0 0 0 1px
              color-mix(
                in oklch,
                var(--muted-foreground) 70%,
                var(--background)
              );
          }
        }
        .pretui-switch[data-size='xs'] {
          font-size: var(--pretui-size-xs, 0.66rem);
        }
        .pretui-switch[data-size='s'] {
          font-size: var(--pretui-size-s, 0.72rem);
        }
        .pretui-switch[data-size='l'] {
          font-size: var(--pretui-size-l, 0.875rem);
        }
        .pretui-switch[data-size='xl'] {
          font-size: var(--pretui-size-xl, 1rem);
        }
        /* Stretches the hit area to the 24px minimum target of WCAG 2.5.8
           on the short axis, leaving the drawn track as it is. A track
           already 24px tall keeps its own box. */
        .pretui-switch::before {
          content: '';
          position: absolute;
          inset: min(0px, calc((100% - 24px) / 2)) 0;
        }
        .pretui-switch:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: 2px;
        }
        .pretui-switch:active:not(:disabled) {
          box-shadow: var(--_edge), var(--shadow-inset);
        }
        .pretui-switch[data-state='checked'] {
          background-color: var(--primary);
        }
        .pretui-switch:disabled {
          opacity: 0.45;
          cursor: default;
        }
        /* VisuallyHidden's clip pattern: read, never shown */
        .pretui-switch-label {
          position: absolute;
          inline-size: 1px;
          block-size: 1px;
          margin: -1px;
          overflow: hidden;
          clip-path: inset(50%);
          white-space: nowrap;
        }
        .pretui-switch-thumb {
          position: absolute;
          top: var(--_pad);
          inset-inline-start: var(--_pad);
          width: calc(var(--_h) - 2 * var(--_pad));
          height: calc(var(--_h) - 2 * var(--_pad));
          border-radius: 50%;
          /* --background rather than --card, which in a dark theme sits
             too close to --input */
          background-color: var(--background);
          box-shadow: 0 0 0 1px
            color-mix(in oklch, var(--foreground) 12%, transparent);
          transition: transform var(--pretui-dur-snap, 180ms)
            var(--pretui-ease-snap, ease);
        }
        .pretui-switch[data-state='checked'] .pretui-switch-thumb {
          transform: translateX(calc(var(--_w) - var(--_h)));
        }
        .pretui-switch[data-state='checked']:dir(rtl) .pretui-switch-thumb {
          transform: translateX(calc(var(--_h) - var(--_w)));
        }
        /* forced colors drop backgrounds and shadows, which are all the
           track and thumb are drawn with */
        @media (forced-colors: active) {
          .pretui-switch {
            border: 1px solid ButtonText;
          }
          /* the border would push the thumb 1px off center */
          .pretui-switch-thumb {
            margin: -1px;
            background-color: ButtonText;
          }
          .pretui-switch[data-state='checked'] {
            background-color: Highlight;
          }
          .pretui-switch[data-state='checked'] .pretui-switch-thumb {
            background-color: HighlightText;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .pretui-switch,
          .pretui-switch-thumb {
            transition: none;
          }
        }
      }
    </style>
  </template>
}

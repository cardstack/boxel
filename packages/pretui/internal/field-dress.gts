// Pretui — the field every TextControl-based control wears (Input, Textarea
// and the typed inputs): the Optional label, the field's positioned box, and
// the error and helper rows under it. A control renders its TextControl in
// the block, plus any glyph or button of its own, and hands the TextControl
// the validation state and ids of the rows that are showing.
import Component from '@glimmer/component';
import { guidFor } from '@ember/object/internals';
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';
import type {
  StatusIconStyle,
  StatusIconTone,
} from '../components/status-icon';

export interface FieldState {
  disabled: boolean;
  filled: boolean;
  invalid: boolean;
  /** the error row's id, while it shows */
  errorId: string | undefined;
  /** the helper row's id, while it shows */
  helperId: string | undefined;
}

/** The Fields on the page by the id of the control each labels, so that
 * control can draw its Field's icon at its own end. Not a provided context:
 * the secure origin renders without the application that sets contexts up. */
export const iconsByControl = new Map<
  string,
  {
    readonly insideIcon: StatusIconTone | undefined;
    readonly insideIconLabel: string | undefined;
    readonly iconStyle: StatusIconStyle;
  }
>();

interface FieldDressSignature {
  Args: {
    optional?: boolean;
    /** A search field with text and a clear action. */
    filled?: boolean;
    invalid?: boolean;
    disabled?: boolean;
    errorMessage?: string;
    /** Announce the error line when it appears; for an error set on a commit,
     * or one of a few fixed messages shown while an entry is invalid, never
     * for text that changes with each keystroke. */
    announceErrors?: boolean;
    helperText?: string;
  };
  Blocks: { default: [FieldState] };
  Element: HTMLDivElement;
}

export class FieldDress extends Component<FieldDressSignature> {
  private guid = guidFor(this);

  @tracked private nativeDisabled = false;

  // A splatted disabled attribute and a disabled fieldset reach the native
  // element without passing through @disabled. Keep its siblings in sync.
  watchDisabled = modifier((box: HTMLElement) => {
    let control = box.querySelector('input, textarea');
    if (!control) return;
    let sync = () => {
      this.nativeDisabled = control.matches(':disabled');
    };
    let observer = new MutationObserver(sync);
    observer.observe(control, { attributeFilter: ['disabled'] });
    for (
      let group = control.closest('fieldset');
      group;
      group = group.parentElement?.closest('fieldset') ?? null
    ) {
      observer.observe(group, { attributeFilter: ['disabled'] });
    }
    if (control.matches(':disabled')) this.nativeDisabled = true;
    return () => observer.disconnect();
  });

  get disabled() {
    return Boolean(this.args.disabled || this.nativeDisabled);
  }
  get invalid() {
    return Boolean(this.args.invalid && !this.disabled);
  }
  get filled() {
    return Boolean(this.args.filled && !this.disabled);
  }

  // A disabled field can't be fixed, so it shows no error. Its helper stays,
  // since it often says why the field is disabled.
  get errorShown() {
    return Boolean(this.invalid && this.args.errorMessage);
  }
  get helperShown() {
    return Boolean(this.args.helperText);
  }
  get errorId() {
    return `${this.guid}-error`;
  }
  get helperId() {
    return `${this.guid}-helper`;
  }
  get state(): FieldState {
    return {
      disabled: this.disabled,
      filled: this.filled,
      invalid: this.invalid,
      errorId: this.errorShown ? this.errorId : undefined,
      helperId: this.helperShown ? this.helperId : undefined,
    };
  }

  <template>
    <div
      class='pretui-inputwrap'
      data-filled={{if this.filled 'true'}}
      ...attributes
    >
      {{#if @optional}}
        <span class='pretui-inputoptional'>Optional</span>
      {{/if}}
      <div class='pretui-inputwrap-field' {{this.watchDisabled}}>
        {{yield this.state}}
      </div>
      {{! present from the first render, so with @announceErrors an error that
          appears in it later is announced }}
      <div aria-live={{if @announceErrors 'polite'}}>
        {{#if this.errorShown}}
          <p
            id={{this.errorId}}
            class='pretui-inputmsg pretui-inputmsg-error'
            data-test-pretui-text-control-error
          >{{@errorMessage}}</p>
        {{/if}}
      </div>
      {{#if this.helperShown}}
        <p
          id={{this.helperId}}
          class='pretui-inputmsg pretui-inputmsg-helper'
          data-test-pretui-text-control-helper
        >{{@helperText}}</p>
      {{/if}}
    </div>
    <style scoped>
      @layer PretComponent {
        /* the kit's field style, Select's trigger the reference: the --field
           face, an --input edge, Button's corner, a
           --boxel-form-control-height-sm height and --boxel-font-size-xs
           type. TextControl draws from these. */
        .pretui-inputwrap {
          --background: var(--field);
          --border: var(--input);
          /* --pretui-row-h: the row height a LayoutControl sets, read first;
             --pretui-field-h: opt-in height knob */
          --_pretui-field-h: var(
            --pretui-row-h,
            var(--pretui-field-h, var(--boxel-form-control-height-sm))
          );
          --_pretui-field-radius: calc(var(--radius) - 0.125rem);
          /* the invalid dress, from the control's own validation or an
             invalid Field: the -ink edge, as on Autocomplete (the fill hue
             misses a boundary's 3:1), and no tint */
          --pretui-invalid-border: var(--destructive-ink);
          --pretui-invalid-background: var(--field);
          --_pretui-field-hover-edge: var(--border);

          position: relative;
          width: 100%;
          /* --pretui-field-font-size: opt-in type-size knob, set beside
             --pretui-field-h where a page wants full-size fields */
          font-size: var(--pretui-field-font-size, var(--boxel-font-size-xs));
          letter-spacing: var(--boxel-ui-label-letter-spacing);
        }
        /* iOS zooms into inputs under 16px on focus */
        @media (pointer: coarse) {
          .pretui-inputwrap {
            font-size: var(--boxel-form-control-touch-font-size);
          }
        }
        .pretui-inputwrap-field {
          /* a button at the field's end (Search's clear, Password's reveal):
             its height, and its inset from the field's edges. TextControl
             reserves its room, and places the icon beside it, from these. */
          --_pretui-field-end-h: 1.25rem;
          --_pretui-field-end-inset: calc(
            (var(--_pretui-field-h) - var(--_pretui-field-end-h)) / 2
          );
          position: relative;
          /* a phone field aligns to this box, not to a centered ancestor */
          text-align: start;
        }
        @media (hover: hover) {
          /* Select's hover edge: toward --foreground, in both schemes. It
             mixes from --border, so an invalid field keeps its error edge on
             hover, darkened. */
          .pretui-inputwrap {
            --_pretui-field-hover-edge: color-mix(
              in oklch,
              var(--foreground) 30%,
              var(--border)
            );
          }
          /* hovering the field or a button inside it (Search's clear,
             Password's reveal), not its message rows. The edge is set one
             level in, so it reads the hover color the wrapper resolved from
             its own --border. */
          .pretui-inputwrap:has(:is(input, textarea, button):hover):not(
              :has(:is(input, textarea):is(:focus, :disabled))
            )
            > .pretui-inputwrap-field {
            --border: var(--_pretui-field-hover-edge);
          }
        }
        /* a disabled field can't be fixed, so it drops the error edge */
        .pretui-inputwrap:has(:is(input, textarea):disabled) {
          --pretui-invalid-border: var(--input);
        }
        /* the control's own validation; Field's rule adds the same edge for a
           Field-level error */
        .pretui-inputwrap:has(:is(input, textarea)[aria-invalid='true']) {
          --border: var(--pretui-invalid-border);
        }
        .pretui-inputoptional {
          display: block;
          margin-block-end: var(--boxel-sp-3xs);
          font-size: var(--boxel-font-size-2xs);
          font-style: oblique;
          text-align: end;
          color: var(--muted-foreground);
        }
        /* a step below the field's text, set in from the field's edge as far
           as its text is; --pretui-field-message-font-size and
           --pretui-field-message-inset: opt-in knobs, set beside
           --pretui-field-font-size */
        .pretui-inputmsg {
          margin-block: var(--boxel-sp-3xs) 0;
          margin-inline: var(--pretui-field-message-inset, 0.625rem) 0;
          font-size: var(
            --pretui-field-message-font-size,
            var(--boxel-font-size-2xs)
          );
        }
        .pretui-inputmsg-error {
          color: var(--destructive-ink);
          font-weight: 500;
        }
        .pretui-inputmsg-helper {
          color: var(--muted-foreground);
        }
      }
    </style>
  </template>
}

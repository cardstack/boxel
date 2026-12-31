// Pretui — the field every TextControl-based control wears (Input, Textarea
// and the typed inputs): the Optional label, the field's positioned box, and
// the error and helper rows under it. A control renders its TextControl in
// the block, plus any glyph or button of its own, and hands the TextControl
// the validation state and ids of the rows that are showing.
import Component from '@glimmer/component';
import { guidFor } from '@ember/object/internals';
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';
import { StatusIcon } from '../components/status-icon';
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
  /** something sits before the entry, inside the field's edge */
  prefixed: boolean;
  suffixed: boolean;
  /** the id of the prefix's text, when it is text */
  prefixId: string | undefined;
  /** the id of the suffix's text, when it is text */
  suffixId: string | undefined;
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

export interface FieldIcon {
  tone: StatusIconTone;
  style: StatusIconStyle | undefined;
  /** the status in words, when nothing else says it, and the id its control
   * is described by */
  label?: string;
  id?: string;
  /** nobody asked for it */
  automatic: boolean;
}

/** The icon at a control's end: the one its Field asks for, or an error icon
 * when it is invalid and nothing describes it. Focus swaps the error edge for
 * the focus ring, so that field needs one; an error row, or any describedBy
 * id (taken to be the caller's message), stands in for it. */
export function iconFor(
  controlId: string | undefined,
  field:
    | Pick<FieldState, 'disabled' | 'invalid' | 'errorId'>
    | undefined,
  describedBy: string | undefined,
): FieldIcon | undefined {
  let labelingField = controlId ? iconsByControl.get(controlId) : undefined;
  let style = labelingField?.iconStyle;
  let tone = labelingField?.insideIcon;
  // A disabled field can't be fixed, so it shows no error icon. An entry the
  // control itself finds invalid shows no other tone.
  if (tone && !(tone === 'danger' ? field?.disabled : field?.invalid)) {
    // aria-invalid already says an error
    let label =
      tone === 'danger' && field?.invalid
        ? undefined
        : labelingField?.insideIconLabel;
    let id = label ? `${controlId}-icon` : undefined;
    return { tone, style, label, id, automatic: false };
  }
  return field?.invalid && !field.errorId && !describedBy
    ? { tone: 'danger', style, automatic: true }
    : undefined;
}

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
    /** Fixed text before and after the control, inside the field's edge. */
    prefix?: string;
    suffix?: string;
    /** The caller filled the prefix or suffix block, with an icon or a
     * button in place of the text. */
    hasPrefixBlock?: boolean;
    hasSuffixBlock?: boolean;
    /** The control's id and the caller's description ids, for the icon after
     * a text suffix. */
    controlId?: string;
    describedBy?: string;
  };
  Blocks: { default: [FieldState]; prefix: []; suffix: [] };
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

  // The prefix and suffix look like part of the control, so a click on one
  // focuses it, unless the click ended a text selection or was on a button.
  focusControl = modifier((affix: HTMLElement) => {
    let focus = (event: Event) => {
      if ((event.target as Element).closest('button, a')) return;
      if (getSelection()?.isCollapsed ?? true) {
        affix.parentElement
          ?.querySelector<HTMLElement>('input, textarea')
          ?.focus();
      }
    };
    affix.addEventListener('click', focus);
    return () => affix.removeEventListener('click', focus);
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
  // TextControl draws the icon, except beside a text suffix, which it goes
  // after. A button stays last.
  get suffixIcon() {
    let { suffix, controlId, describedBy } = this.args;
    return suffix ? iconFor(controlId, this.state, describedBy) : undefined;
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
  get prefixId() {
    return `${this.guid}-prefix`;
  }
  get suffixId() {
    return `${this.guid}-suffix`;
  }
  get prefixed() {
    return Boolean(this.args.prefix || this.args.hasPrefixBlock);
  }
  get suffixed() {
    return Boolean(this.args.suffix || this.args.hasSuffixBlock);
  }
  get affixed() {
    return this.prefixed || this.suffixed;
  }
  get state(): FieldState {
    return {
      prefixed: this.prefixed,
      suffixed: this.suffixed,
      prefixId: this.args.prefix ? this.prefixId : undefined,
      suffixId: this.args.suffix ? this.suffixId : undefined,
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
      <div
        class='pretui-inputwrap-field'
        data-affixed={{if this.affixed 'true'}}
        {{this.watchDisabled}}
      >
        {{#if @hasPrefixBlock}}
          <div
            class='pretui-inputslot pretui-inputslot-prefix'
            {{this.focusControl}}
            data-test-pretui-input-prefix
          >{{yield to='prefix'}}</div>
        {{else if @prefix}}
          {{! cut from its start when it is long: the end is the part next to
              the entry }}
          <span
            id={{this.prefixId}}
            class='pretui-inputaffix pretui-inputaffix-prefix'
            title={{@prefix}}
            {{this.focusControl}}
            data-test-pretui-input-prefix
          ><bdi dir='ltr'>{{@prefix}}</bdi></span>
        {{/if}}
        <div class='pretui-inputwrap-control'>
          {{yield this.state}}
        </div>
        {{#if @hasSuffixBlock}}
          <div
            class='pretui-inputslot pretui-inputslot-suffix'
            {{this.focusControl}}
            data-test-pretui-input-suffix
          >{{yield to='suffix'}}</div>
        {{else if @suffix}}
          <span
            id={{this.suffixId}}
            class='pretui-inputaffix pretui-inputaffix-suffix'
            dir='auto'
            title={{@suffix}}
            {{this.focusControl}}
            data-test-pretui-input-suffix
          >{{@suffix}}</span>
        {{/if}}
        {{#if this.suffixIcon}}
          <StatusIcon
            @tone={{this.suffixIcon.tone}}
            @style={{this.suffixIcon.style}}
            @label={{this.suffixIcon.label}}
            id={{this.suffixIcon.id}}
            class='pretui-inputaffix-icon'
            data-automatic={{if this.suffixIcon.automatic 'true'}}
            data-test-pretui-text-control-icon={{this.suffixIcon.tone}}
          />
        {{/if}}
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
      @layer PretComponent, PretComposite;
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
          /* from inside the field's 1px edge to its text, Select's inset */
          --_pretui-field-inset: calc(0.625rem - 1px);
          /* the room the entry keeps beside a long prefix or suffix */
          --_pretui-field-entry-min-w: 4rem;
          /* the invalid dress, from the control's own validation or an
             invalid Field: the -ink edge, as on Autocomplete (the fill hue
             misses a boundary's 3:1), and no tint */
          --pretui-invalid-border: var(--destructive-ink);
          --pretui-invalid-background: var(--field);
          --_pretui-field-hover-edge: var(--border);

          position: relative;
          width: 100%;
          /* a long prefix or suffix is cut rather than widening the row */
          min-width: 0;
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
          /* a phone field aligns to this box, not to a centered ancestor */
          text-align: start;
        }
        /* holds the control and the glyphs and buttons placed over it, so
           they stay beside the entry, inside any prefix or suffix */
        .pretui-inputwrap-control {
          position: relative;
        }
        /* with a prefix or suffix, the box draws the field's edge, face and
           focus ring around all three parts, and TextControl draws none */
        .pretui-inputwrap-field[data-affixed] {
          display: flex;
          align-items: center;
          box-sizing: border-box;
          min-height: var(--_pretui-field-h);
          background-color: var(--background);
          border: 1px solid var(--border);
          border-radius: var(--_pretui-field-radius);
          outline: 0 solid transparent;
          outline-offset: -1px;
          transition:
            border-color var(--boxel-transition),
            outline-color var(--boxel-transition);
        }
        .pretui-inputwrap-field[data-affixed]:has(:is(input, textarea):focus) {
          outline: 2px solid var(--ring);
          border-color: var(--ring);
        }
        /* the box dims once, so nothing inside it dims again */
        .pretui-inputwrap-field[data-affixed]:has(
            :is(input, textarea):disabled
          ) {
          opacity: var(--boxel-disabled-opacity);
        }
        .pretui-inputwrap-field[data-affixed]:has(:is(input, textarea):disabled)
          > .pretui-inputwrap-control {
          --boxel-disabled-opacity: 1;
        }
        /* the control is the field's full height, over the box's 1px edge, so
           its text and glyphs sit where they do in a field with no affix */
        .pretui-inputwrap-field[data-affixed] > .pretui-inputwrap-control {
          flex: 1 1 0;
          min-width: var(--_pretui-field-entry-min-w);
          margin-block: -1px;
        }
        .pretui-inputaffix {
          flex: 0 1 auto;
          min-width: 0;
          max-width: 50%;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          line-height: var(--boxel-form-control-line-height-sm);
          color: var(--muted-foreground);
          cursor: text;
        }
        .pretui-inputwrap-field:has(:is(input, textarea):disabled)
          > :is(.pretui-inputaffix, .pretui-inputslot) {
          cursor: default;
        }
        /* cuts a long prefix from its start */
        .pretui-inputaffix-prefix {
          direction: rtl;
        }
        /* the same inset from the edge as the text of a field with no affix;
           on the box, since the prefix's own start is its right side */
        .pretui-inputwrap-field:has(> .pretui-inputaffix-prefix) {
          padding-inline-start: var(--_pretui-field-inset);
        }
        .pretui-inputwrap-field:has(> .pretui-inputaffix-suffix) {
          padding-inline-end: var(--_pretui-field-inset);
        }
        /* an icon or a button in place of the text */
        .pretui-inputslot {
          display: flex;
          flex: none;
          align-items: center;
          align-self: stretch;
          color: var(--muted-foreground);
          cursor: text;
        }
        .pretui-inputslot-prefix {
          padding-inline-start: var(--_pretui-field-inset);
        }
        .pretui-inputslot-suffix {
          padding-inline-end: var(--_pretui-field-inset);
        }
        /* an icon needs more room beside the entry than text does */
        .pretui-inputwrap-field:has(> .pretui-inputslot-prefix) {
          --_pretui-prefix-gap: var(--boxel-sp-2xs);
        }
        .pretui-inputwrap-field:has(> .pretui-inputslot-suffix) {
          --_pretui-suffix-gap: var(--boxel-sp-2xs);
        }
        /* a button fills its end of the field, inside the box's 1px edge,
           and a line in the edge's color, but not the focus ring's,
           sets it off */
        .pretui-inputslot:has(> :is(button, a)) {
          --pretui-row-h: calc(var(--_pretui-field-h) - 2px);
          --pretui-button-radius: calc(var(--_pretui-field-radius) - 1px);
          align-items: stretch;
          padding: 0;
        }
        /* the entry stops as far from that line as from the field's edge */
        .pretui-inputwrap-field:has(> .pretui-inputslot-prefix > :is(button, a)) {
          --_pretui-prefix-gap: var(--_pretui-field-inset);
        }
        .pretui-inputwrap-field:has(> .pretui-inputslot-suffix > :is(button, a)) {
          --_pretui-suffix-gap: var(--_pretui-field-inset);
        }
        .pretui-inputslot-prefix:has(> :is(button, a)) {
          border-inline-end: 1px solid var(--border);
        }
        .pretui-inputslot-suffix:has(> :is(button, a)) {
          border-inline-start: 1px solid var(--border);
        }
        .pretui-inputaffix-icon {
          margin-inline-start: var(--boxel-sp-4xs);
          pointer-events: none;
        }
        .pretui-inputaffix-icon[data-automatic] {
          display: var(--pretui-invalid-icon-display, inline-grid);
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
          /* hovering the field, its prefix or suffix, or a button inside it
             (Search's clear, Password's reveal), not its message rows. The
             edge is set one level in, so it reads the hover color the wrapper
             resolved from its own --border. */
          .pretui-inputwrap:has(
              :is(
                  input,
                  textarea,
                  button,
                  .pretui-inputaffix,
                  .pretui-inputslot
                ):hover
            ):not(:has(:is(input, textarea):is(:focus, :disabled)))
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
          margin-inline: var(
              --pretui-field-message-inset,
              calc(var(--_pretui-field-inset) + 1px)
            )
            0;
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
      @layer PretComposite {
        /* square corners beside the divider */
        .pretui-inputslot-prefix > :is(button, a) {
          border-start-end-radius: 0;
          border-end-end-radius: 0;
        }
        .pretui-inputslot-suffix > :is(button, a) {
          border-start-start-radius: 0;
          border-end-start-radius: 0;
        }
        /* the focus ring goes inside, clear of the divider and the field's
           edge; host's and the secure origin's global button focus rules read
           their offset from --host-outline-offset */
        .pretui-inputslot > :is(button, a):focus-visible {
          outline-offset: -2px;
          --host-outline-offset: -2px;
        }
        .pretui-inputwrap-field:has(:is(input, textarea):disabled)
          > .pretui-inputslot
          > :is(button, a) {
          opacity: 1;
        }
      }
    </style>
  </template>
}

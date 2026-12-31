// Pretui — TextControl: the native text-entry control under Input, Textarea
// and the typed inputs. It renders inside FieldDress, which defines the
// field's tokens and its message rows; TextControl wires the control to those
// rows and draws the field, except beside a prefix or suffix, when FieldDress
// draws its edge.
import Component from '@glimmer/component';
import { on } from '@ember/modifier';
import { iconFor } from './field-dress';
import type { FieldState } from './field-dress';
import { StatusIcon } from '../components/status-icon';

// The text-entry types. Choice, file and color inputs are other controls.
export const INPUT_TYPES = [
  'text',
  'email',
  'password',
  'number',
  'url',
  'tel',
  'search',
  'date',
  'datetime-local',
  'time',
  'month',
  'week',
] as const;
export type InputType = (typeof INPUT_TYPES)[number];

interface TextControlSignature {
  Args: {
    id?: string;
    /** a `<textarea>` instead of an `<input>` */
    multiline?: boolean;
    type?: InputType;
    value?: string | number | null;
    placeholder?: string;
    disabled?: boolean;
    readonly?: boolean;
    required?: boolean;
    field?: FieldState;
    autocomplete?: string;
    min?: number;
    max?: number;
    step?: number;
    /** the caller's description ids, read after the field's prefix and
     * suffix and before its error and helper rows */
    describedBy?: string;
    /** a glyph sits at the start, or a button at the end, of the field */
    hasStart?: boolean;
    hasEnd?: boolean;
    onInput?: (value: string) => void;
    onChange?: (event: Event) => void;
    onBlur?: (event: Event) => void;
  };
  Element: HTMLInputElement | HTMLTextAreaElement;
}

export class TextControl extends Component<TextControlSignature> {
  get type() {
    return this.args.type ?? 'text';
  }
  get fieldIcon() {
    return iconFor(this.args.id, this.args.field, this.args.describedBy);
  }
  // beside a text suffix, FieldDress draws it, after the suffix
  get icon() {
    return this.args.field?.suffixId ? undefined : this.fieldIcon;
  }
  get end() {
    if (this.args.hasEnd) {
      return this.icon ? 'button-and-icon' : 'button';
    }
    return this.icon ? 'icon' : undefined;
  }
  // A caller's own aria-describedby, splatted later, replaces this list.
  get describedBy() {
    let ids = [
      this.args.field?.prefixId,
      this.args.field?.suffixId,
      this.args.describedBy,
      this.args.field?.errorId,
      this.args.field?.helperId,
      this.fieldIcon?.id,
    ]
      .filter(Boolean)
      .join(' ');
    return ids || undefined;
  }
  handleInput = (event: Event) => {
    this.args.onInput?.(
      (event.target as HTMLInputElement | HTMLTextAreaElement).value,
    );
  };
  handleChange = (event: Event) => {
    this.args.onChange?.(event);
  };
  handleBlur = (event: Event) => {
    this.args.onBlur?.(event);
  };
  <template>
    {{#if @multiline}}
      <textarea
        class='pretui-textcontrol'
        id={{@id}}
        value={{@value}}
        placeholder={{@placeholder}}
        disabled={{@disabled}}
        readonly={{@readonly}}
        required={{@required}}
        autocomplete={{@autocomplete}}
        aria-invalid={{if @field.invalid 'true'}}
        aria-errormessage={{@field.errorId}}
        aria-describedby={{this.describedBy}}
        data-has-end={{this.end}}
        {{on 'input' this.handleInput}}
        {{on 'change' this.handleChange}}
        {{on 'blur' this.handleBlur}}
        data-test-pretui-text-control
        ...attributes
      ></textarea>
    {{else}}
      <input
        class='pretui-textcontrol'
        id={{@id}}
        type={{this.type}}
        value={{@value}}
        placeholder={{@placeholder}}
        min={{@min}}
        max={{@max}}
        step={{@step}}
        disabled={{@disabled}}
        readonly={{@readonly}}
        required={{@required}}
        autocomplete={{@autocomplete}}
        aria-invalid={{if @field.invalid 'true'}}
        aria-errormessage={{@field.errorId}}
        aria-describedby={{this.describedBy}}
        data-prefixed={{if @field.prefixed 'true'}}
        data-suffixed={{if @field.suffixed 'true'}}
        data-has-start={{if @hasStart 'true'}}
        data-has-end={{this.end}}
        {{on 'input' this.handleInput}}
        {{on 'change' this.handleChange}}
        {{on 'blur' this.handleBlur}}
        data-test-pretui-text-control
        ...attributes
      />
    {{/if}}
    {{#if this.icon}}
      <StatusIcon
        @tone={{this.icon.tone}}
        @style={{this.icon.style}}
        @label={{this.icon.label}}
        id={{this.icon.id}}
        class='pretui-textcontrol-icon'
        data-automatic={{if this.icon.automatic 'true'}}
        data-beside-button={{if @hasEnd 'true'}}
        data-test-pretui-text-control-icon={{this.icon.tone}}
      />
    {{/if}}
    <style scoped>
      @layer PretComponent {
        /* Select's text inset on both sides, less the 1px border. A glyph at
           the start or a button at the end widens that side. Borders,
           padding-block and --boxel-form-control-line-height-sm add up to
           --boxel-form-control-height-sm, so change them together. */
        .pretui-textcontrol {
          --_inset: calc(0.625rem - 1px);
          box-sizing: border-box;
          display: block;
          width: 100%;
          min-width: 0;
          max-width: 100%;
          min-height: var(--_pretui-field-h);
          margin: 0;
          padding-block: 0.25rem;
          padding-inline: var(--_inset);
          font: inherit;
          letter-spacing: inherit;
          line-height: var(--boxel-form-control-line-height-sm);
          color: var(--foreground);
          background-color: var(--background);
          border: 1px solid var(--border);
          border-radius: var(--_pretui-field-radius);
          /* forced colors paint a transparent outline, so it only gets a
             width on focus; at rest it would look the same as the ring */
          outline: 0 solid transparent;
          outline-offset: -1px;
          transition:
            border-color var(--boxel-transition),
            outline-color var(--boxel-transition);
        }
        /* beside a prefix or suffix, FieldDress draws the edge, face and ring
           around all the parts */
        .pretui-textcontrol:is([data-prefixed], [data-suffixed]) {
          background-color: transparent;
          border: 0;
        }
        .pretui-textcontrol[data-prefixed] {
          padding-inline-start: var(--_pretui-prefix-gap, var(--boxel-sp-4xs));
        }
        .pretui-textcontrol[data-suffixed] {
          padding-inline-end: var(--_pretui-suffix-gap, var(--boxel-sp-4xs));
        }
        .pretui-textcontrol[data-has-start] {
          padding-inline-start: 1.875rem;
        }
        .pretui-textcontrol[data-has-end] {
          padding-inline-end: 1.875rem;
        }
        /* the button's inset grows with the field's height, so the icon beside
           it and the room for them do too. A 0.375rem gap follows the button, and
           the 1rem icon when there is one; the field's 1px border adds to the
           gap before the text. */
        .pretui-textcontrol[data-has-end='button'] {
          padding-inline-end: calc(
            var(--_pretui-field-end-inset) + var(--_pretui-field-end-h) +
              0.375rem
          );
        }
        .pretui-textcontrol[data-has-end='button-and-icon'] {
          padding-inline-end: calc(
            var(--_pretui-field-end-inset) + var(--_pretui-field-end-h) +
              1.75rem
          );
        }
        /* browsers lay a phone field out left to right on a right-to-left
           page too, which would leave the icon's room on the wrong side; this
           keeps the page's sides, the number's own order, and its place at the
           page's reading start */
        .pretui-textcontrol[type='tel'] {
          direction: inherit;
          unicode-bidi: plaintext;
          text-align: -webkit-match-parent;
          text-align: match-parent;
        }
        .pretui-textcontrol-icon {
          position: absolute;
          top: calc(var(--_pretui-field-h) / 2);
          translate: 0 -50%;
          inset-inline-end: var(--boxel-sp-xs);
          pointer-events: none;
        }
        .pretui-textcontrol-icon[data-beside-button] {
          inset-inline-end: calc(
            var(--_pretui-field-end-inset) + var(--_pretui-field-end-h) +
              0.375rem
          );
        }
        /* --pretui-invalid-icon-display: none hides an icon nobody asked for,
           for a wrapper whose own message describes the field */
        .pretui-textcontrol-icon[data-automatic] {
          display: var(--pretui-invalid-icon-display, inline-grid);
        }
        /* a search field draws the kit's magnifier and, in SearchInput, its
           own clear button, so not the browser's */
        .pretui-textcontrol[type='search'] {
          appearance: none;
        }
        .pretui-textcontrol[type='search']::-webkit-search-decoration,
        .pretui-textcontrol[type='search']::-webkit-search-cancel-button {
          appearance: none;
        }
        .pretui-textcontrol[type='number'] {
          font-variant-numeric: tabular-nums;
        }
        textarea.pretui-textcontrol {
          min-height: 4rem;
          padding-block: calc(0.5rem - 1px);
          line-height: inherit;
          resize: vertical;
        }
        .pretui-textcontrol::placeholder {
          color: var(--muted-foreground);
          opacity: 1;
        }
        /* an example number keeps its own order too */
        .pretui-textcontrol[type='tel']::placeholder {
          unicode-bidi: plaintext;
        }
        /* the kit's 2px --ring outline over a --ring edge; it replaces the
           error edge too, as GOV.UK, Carbon and Primer do */
        .pretui-textcontrol:focus {
          outline: 2px solid var(--ring);
          border-color: var(--ring);
        }
        .pretui-textcontrol:is([data-prefixed], [data-suffixed]):focus {
          outline: none;
        }
        .pretui-textcontrol:disabled {
          opacity: var(--boxel-disabled-opacity);
          resize: none;
        }
        .pretui-textcontrol:disabled ~ .pretui-textcontrol-icon {
          opacity: var(--boxel-disabled-opacity);
        }
      }
    </style>
  </template>
}

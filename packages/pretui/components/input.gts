// Pretui — Input: the kit's single-line text control.
import Component from '@glimmer/component';
import { emit, firstDefined } from '../pretui-primitives';
import type { ControlAliasArgs } from '../pretui-primitives';
import { FieldDress } from '../internal/field-dress';
import { TextControl, type InputType } from '../internal/text-control';
import { SearchGlyph } from '../internal/search-glyph';

export { INPUT_TYPES, type InputType } from '../internal/text-control';

export interface InputSignature {
  Args: ControlAliasArgs & {
    value?: string;
    placeholder?: string;
    type?: InputType;
    invalid?: boolean;
    disabled?: boolean;
    controlId?: string;
    onInput?: (value: string) => void;
    /** additive — helper line under the control */
    helperText?: string;
    /** additive — error line under the control; renders while @invalid */
    errorMessage?: string;
    /** additive — announce the error line when it appears; for an error
     * set on a commit, or one of a few fixed messages shown while an entry is
     * invalid, never for text that changes with each keystroke */
    announceErrors?: boolean;
    /** additive — the id (or ids) of elements that describe the control, such
     * as a note under it; read with the error and helper lines */
    describedBy?: string;
    /** additive — native required; also suppresses the optional indicator */
    required?: boolean;
    /** additive — renders an 'Optional' indicator above the control */
    optional?: boolean;
    /** additive — native readonly */
    readonly?: boolean;
    /** fixed text before the entry, inside the field, such as `$` or
     * `https://`; cut from its start when it is long */
    prefix?: string;
    /** fixed text after the entry, inside the field, such as `kg` or
     * `.example.com`; cut from its end when it is long */
    suffix?: string;
    /** alias — React Aria / Base UI spelling of @invalid */
    isInvalid?: boolean;
    /** alias for @helperText — the shadcn/Chakra Field spelling */
    description?: string;
  };
  Blocks: {
    /** an icon or a button in place of @prefix */
    prefix: [];
    /** an icon or a button in place of @suffix, such as a form's submit */
    suffix: [];
  };
  Element: HTMLInputElement;
}

// Input is a TextControl in FieldDress. Splatted attributes and modifiers
// land on the `<input>`, so aria-label, autocomplete and the like keep
// working. A search Input draws the kit's magnifier at the start.
export class Input extends Component<InputSignature> {
  get invalid() {
    return firstDefined(this.args.invalid, this.args.isInvalid) ?? false;
  }
  get disabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled);
  }
  get required() {
    return firstDefined(this.args.required, this.args.isRequired);
  }
  get readonly() {
    return firstDefined(
      this.args.readonly,
      this.args.isReadOnly,
      this.args.readOnly,
    );
  }
  get helperText() {
    return firstDefined(this.args.helperText, this.args.description);
  }
  get isSearch() {
    return this.args.type === 'search';
  }
  get showOptional() {
    return Boolean(this.args.optional) && !this.required;
  }
  handleInput = (value: string) => {
    emit(
      [this.args.onInput, this.args.onChange, this.args.onValueChange],
      value,
    );
  };
  <template>
    <FieldDress
      @optional={{this.showOptional}}
      @invalid={{this.invalid}}
      @disabled={{this.disabled}}
      @errorMessage={{@errorMessage}}
      @announceErrors={{@announceErrors}}
      @helperText={{this.helperText}}
      @prefix={{unless (has-block 'prefix') @prefix}}
      @suffix={{unless (has-block 'suffix') @suffix}}
      @hasPrefixBlock={{has-block 'prefix'}}
      @hasSuffixBlock={{has-block 'suffix'}}
      @controlId={{@controlId}}
      @describedBy={{@describedBy}}
      data-test-pretui-input
    >
      <:prefix>{{yield to='prefix'}}</:prefix>
      <:default as |field|>
        <TextControl
          @id={{@controlId}}
          @type={{@type}}
          @value={{@value}}
          @placeholder={{@placeholder}}
          @disabled={{this.disabled}}
          @readonly={{this.readonly}}
          @required={{this.required}}
          @field={{field}}
          @describedBy={{@describedBy}}
          @hasStart={{this.isSearch}}
          @onInput={{this.handleInput}}
          ...attributes
        />
        {{#if this.isSearch}}
          <SearchGlyph @dimmed={{field.disabled}} />
        {{/if}}
      </:default>
      <:suffix>{{yield to='suffix'}}</:suffix>
    </FieldDress>
  </template>
}

// Pretui — Textarea: the kit's multi-line text control.
import Component from '@glimmer/component';
import { emit, firstDefined } from '../pretui-primitives';
import type { ControlAliasArgs } from '../pretui-primitives';
import { FieldDress } from '../internal/field-dress';
import { TextControl } from '../internal/text-control';

export interface TextareaSignature {
  Args: ControlAliasArgs & {
    value?: string;
    placeholder?: string;
    invalid?: boolean;
    controlId?: string;
    onInput?: (value: string) => void;
    /** additive — see Input */
    disabled?: boolean;
    helperText?: string;
    errorMessage?: string;
    describedBy?: string;
    required?: boolean;
    optional?: boolean;
    readonly?: boolean;
    /** aliases — see Input */
    isInvalid?: boolean;
    description?: string;
  };
  Element: HTMLTextAreaElement;
}

// Input's TextControl as a `<textarea>`, 4rem tall at least and resizable
// in the block direction only, in the same FieldDress.
export class Textarea extends Component<TextareaSignature> {
  get invalid() {
    return firstDefined(this.args.invalid, this.args.isInvalid) ?? false;
  }
  get disabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled);
  }
  get required() {
    return firstDefined(this.args.required, this.args.isRequired);
  }
  get showOptional() {
    return Boolean(this.args.optional) && !this.required;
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
      @helperText={{this.helperText}}
      data-test-pretui-textarea
      as |messages|
    >
      <TextControl
        @multiline={{true}}
        @id={{@controlId}}
        @value={{@value}}
        @placeholder={{@placeholder}}
        @disabled={{this.disabled}}
        @readonly={{this.readonly}}
        @required={{this.required}}
        @invalid={{this.invalid}}
        @describedBy={{@describedBy}}
        @errorId={{messages.errorId}}
        @helperId={{messages.helperId}}
        @onInput={{this.handleInput}}
        ...attributes
      />
    </FieldDress>
  </template>
}

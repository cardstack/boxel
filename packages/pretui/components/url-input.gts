// Pretui — UrlInput: a URL field with blur-gated validation.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { emit, firstDefined } from '../pretui-primitives';
import type { ControlAliasArgs } from '../pretui-primitives';
import { FieldDress } from '../internal/field-dress';
import { TextControl } from '../internal/text-control';

// A TextControl @type='url' with an EmailInput-shaped validation surface:
// blur-gated first error (URL parse + http/https protocol check), and live
// revalidation once touched so recovery is instant. data-state on the
// wrapper reflects initial, invalid or valid. @onInput(value) +
// @onValidation(error | null), exactly the EmailInput split.

export interface UrlInputSignature {
  Args: ControlAliasArgs & {
    value?: string;
    placeholder?: string;
    disabled?: boolean;
    required?: boolean;
    controlId?: string;
    /** ids of elements that describe the control, read before its error */
    describedBy?: string;
    onInput?: (value: string) => void;
    onValidation?: (error: string | null) => void;
  };
  Element: HTMLInputElement;
}

export class UrlInput extends Component<UrlInputSignature> {
  @tracked internal = this.args.value ?? '';
  @tracked touched = false;
  @tracked error: string | null = null;

  get current() {
    return this.args.value ?? this.internal;
  }
  get state() {
    if (!this.touched) {
      return 'initial';
    }
    if (this.error) {
      return 'invalid';
    }
    return this.current ? 'valid' : 'initial';
  }
  get errorMessage() {
    return this.error ?? undefined;
  }
  get invalid() {
    return this.state === 'invalid';
  }
  private validate(v: string): string | null {
    if (!v) {
      return this.required ? 'URL is required.' : null;
    }
    let parsed;
    try {
      parsed = new URL(v);
    } catch {
      return 'Not a valid URL — include the protocol (https://…).';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'URL must use http:// or https://.';
    }
    return null;
  }
  private report(error: string | null) {
    this.error = error;
    this.args.onValidation?.(error);
  }
  get disabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled);
  }
  get required() {
    return firstDefined(this.args.required, this.args.isRequired);
  }
  handleInput = (value: string) => {
    this.internal = value;
    emit(
      [this.args.onInput, this.args.onChange, this.args.onValueChange],
      value,
    );
    if (this.touched) {
      this.report(this.validate(value));
    }
  };
  handleBlur = (_ev: Event) => {
    this.touched = true;
    this.report(this.validate(this.current));
  };
  <template>
    <FieldDress
      @invalid={{this.invalid}}
      @disabled={{this.disabled}}
      @errorMessage={{this.errorMessage}}
      data-state={{this.state}}
      data-test-pretui-url-input
      as |field|
    >
      <TextControl
        @id={{@controlId}}
        @type='url'
        @value={{this.current}}
        @placeholder={{@placeholder}}
        @disabled={{this.disabled}}
        @required={{this.required}}
        @field={{field}}
        @describedBy={{@describedBy}}
        @onInput={{this.handleInput}}
        @onBlur={{this.handleBlur}}
        ...attributes
      />
    </FieldDress>
  </template>
}

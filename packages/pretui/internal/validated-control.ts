// Pretui — the behavior EmailInput and PhoneInput share: the entry as the
// user typed it, when its error shows, and what the caller hears about it.
// Each control draws its own template and supplies `check`.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';
import { emit, firstDefined } from '../pretui-primitives';
import type { ControlAliasArgs } from '../pretui-primitives';

export interface ValidatedControlSignature {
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

export interface EntryCheck {
  /** what the caller receives for the entry */
  value: string;
  /** how the entry reads once the user leaves the field */
  display: string;
  error: string | null;
}

export abstract class ValidatedControl extends Component<ValidatedControlSignature> {
  @tracked entry = this.entryFor(this.args.value);
  // A stored value that is already invalid shows its error from the start.
  @tracked private showsError = Boolean(this.args.value);
  private seenValue = this.args.value;
  private reportedValue: string | undefined;

  protected abstract check(entry: string): EntryCheck;

  // The entry follows @value only when @value changes to something this
  // control didn't report, so an owner that stores just the valid entries, or
  // a normalized form of them, doesn't overwrite what is being typed.
  followValue = modifier((_control: HTMLElement, [value]: [string?]) => {
    if (value === this.seenValue) {
      return;
    }
    this.seenValue = value;
    if ((value ?? '') !== this.reportedValue) {
      this.entry = this.entryFor(value);
      this.showsError = Boolean(value);
    }
  });

  private entryFor(value = '') {
    let { display, error } = this.check(value);
    return error === null ? display : value;
  }

  get disabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled);
  }
  get required() {
    return firstDefined(this.args.required, this.args.isRequired);
  }
  get errorMessage() {
    return (this.showsError && this.check(this.entry).error) || undefined;
  }
  get invalid() {
    return this.errorMessage !== undefined;
  }
  get state() {
    if (this.invalid) {
      return 'invalid';
    }
    return this.entry && this.check(this.entry).error === null
      ? 'valid'
      : 'initial';
  }

  private report() {
    let { value, error } = this.check(this.entry);
    this.reportedValue = value;
    emit(
      [this.args.onInput, this.args.onChange, this.args.onValueChange],
      value,
    );
    this.args.onValidation?.(error);
  }

  // An error waits for blur, then stays, following the entry, until the entry
  // is valid. The next mistake waits for blur again.
  handleInput = (entry: string) => {
    let wasInvalid = this.invalid;
    this.entry = entry;
    this.showsError = wasInvalid && this.check(entry).error !== null;
    this.report();
  };
  handleBlur = () => {
    this.entry = this.check(this.entry).display;
    this.showsError = true;
    this.report();
  };
}

// Pretui — EmailInput: an email field that checks the address's format.
import { FieldDress } from '../internal/field-dress';
import { TextControl } from '../internal/text-control';
import { ValidatedControl } from '../internal/validated-control';
import type { ValidatedControlSignature } from '../internal/validated-control';

export type EmailInputSignature = ValidatedControlSignature;

// Format feedback while filling in a form, not proof that the address exists.
function emailError(email: string): string | null {
  if (!email) {
    return 'Enter an email address';
  }
  let [local, domain, ...rest] = email.split('@');
  if (domain === undefined) {
    return 'Email must include an "@" symbol';
  }
  if (rest.length) {
    return 'Email must contain only one "@" symbol';
  }
  if (!local) {
    return 'Enter a value before "@"';
  }
  if (!domain) {
    return 'Enter a domain after "@"';
  }
  if (/[\s"(),:;<>[\]\\]/.test(local)) {
    return 'Remove spaces, commas, and other punctuation before "@"';
  }
  if (local.split('.').includes('')) {
    return 'The part before "@" cannot start or end with "." or contain consecutive dots';
  }
  if (/\s/.test(domain)) {
    return 'Remove spaces after "@"';
  }
  let labels = domain.split('.');
  if (labels.length < 2) {
    return 'Domain must include a period, like "example.com"';
  }
  if (labels.includes('')) {
    return 'The domain cannot start or end with "." or contain consecutive dots';
  }
  if (labels.some((label) => label.startsWith('-') || label.endsWith('-'))) {
    return 'No part of the domain can start or end with a hyphen';
  }
  return null;
}

export class EmailInput extends ValidatedControl {
  protected check(entry: string) {
    let value = entry.trim();
    return {
      value,
      display: value,
      error: value || this.required ? emailError(value) : null,
    };
  }
  <template>
    <FieldDress
      @invalid={{this.invalid}}
      @disabled={{this.disabled}}
      @errorMessage={{this.errorMessage}}
      @announceErrors={{true}}
      data-state={{this.state}}
      data-test-pretui-email-input
      as |field|
    >
      <TextControl
        @id={{@controlId}}
        @type='email'
        @value={{this.entry}}
        @placeholder={{if @placeholder @placeholder 'Enter email'}}
        @disabled={{this.disabled}}
        @required={{this.required}}
        @field={{field}}
        @describedBy={{@describedBy}}
        @onInput={{this.handleInput}}
        @onBlur={{this.handleBlur}}
        {{this.followValue @value}}
        ...attributes
      />
    </FieldDress>
  </template>
}

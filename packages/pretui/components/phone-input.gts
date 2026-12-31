// Pretui — PhoneInput: a phone field that reports E.164 numbers.
import { getAsYouType, parsePhoneNumber } from 'awesome-phonenumber';
import { FieldDress } from '../internal/field-dress';
import { TextControl } from '../internal/text-control';
import { ValidatedControl } from '../internal/validated-control';
import type {
  EntryCheck,
  ValidatedControlSignature,
} from '../internal/validated-control';

export type PhoneInputSignature = ValidatedControlSignature;

// The region a number without a leading "+" is read in.
const REGION = 'US';

export class PhoneInput extends ValidatedControl {
  protected check(entry: string): EntryCheck {
    let text = entry.trim();
    if (!text) {
      return {
        value: '',
        display: '',
        error: this.required ? 'Enter a phone number' : null,
      };
    }

    let hasCountryCode = text.startsWith('+');
    let digits = text.replace(/\D/g, '');
    let value = hasCountryCode ? `+${digits}` : digits;
    let parsed = hasCountryCode
      ? parsePhoneNumber(value)
      : parsePhoneNumber(value, { regionCode: REGION });
    if (parsed.valid) {
      let { e164, international } = parsed.number;
      return { value: e164, display: international, error: null };
    }

    let error =
      'Enter a valid phone number. Numbers with a country code must start with "+"';
    if (!digits) {
      return { value: text, display: text, error };
    }
    if (parsed.possibility === 'too-short') {
      error = 'Phone number is too short. Check for missing digits';
    } else if (parsed.possibility === 'too-long') {
      error = 'Phone number is too long. Check for extra digits';
    } else if (
      parsed.possibility === 'invalid-country-code' &&
      hasCountryCode
    ) {
      error = 'Enter a valid country calling code';
    }
    return { value, display: getAsYouType(REGION).reset(value), error };
  }
  <template>
    <FieldDress
      @invalid={{this.invalid}}
      @disabled={{this.disabled}}
      @errorMessage={{this.errorMessage}}
      @announceErrors={{true}}
      data-state={{this.state}}
      data-test-pretui-phone-input
      as |field|
    >
      <TextControl
        @id={{@controlId}}
        @type='tel'
        @value={{this.entry}}
        @placeholder={{if @placeholder @placeholder 'Enter phone'}}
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

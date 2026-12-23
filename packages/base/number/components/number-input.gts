import GlimmerComponent from '@glimmer/component';
import { NumberInput as PretNumberInput } from '@cardstack/pretui/components/number-input';
import { hasValue } from '../util/index';

// Options interface for number input
export interface NumberInputOptions {
  decimals?: number;
  prefix?: string;
  suffix?: string;
  min?: number;
  max?: number;
}

interface Signature {
  Args: {
    value: number | null;
    config: NumberInputOptions;
    onChange: (value: number | null) => void;
    disabled?: boolean;
  };
}

function rangeMessage(min?: number, max?: number) {
  if (min !== undefined && max !== undefined) {
    return `Value must be between ${min} and ${max}`;
  } else if (min !== undefined) {
    return `Value must be at least ${min}`;
  } else if (max !== undefined) {
    return `Value must be at most ${max}`;
  }
  return '';
}

// Pret UI's NumberInput shows an out-of-range value as an error while it is
// typed, and clamps it to the range when the entry is committed.
export default class NumberInput extends GlimmerComponent<Signature> {
  get value() {
    return hasValue(this.args.value) ? this.args.value : null;
  }

  <template>
    <PretNumberInput
      @value={{this.value}}
      @min={{@config.min}}
      @max={{@config.max}}
      @rangeMessage={{rangeMessage}}
      @onInput={{@onChange}}
      @disabled={{@disabled}}
      data-test-number-input
    />
  </template>
}

import { primitive, Component, FieldDef } from './card-api';
import { Input } from '@cardstack/pretui/components/input';
import { not } from '@cardstack/pretui/helpers';
import { TextInputValidator } from './text-input-validator';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { ignoredByPasswordManagers } from './components/password-managers';
import Number99SmallIcon from '@cardstack/boxel-icons/number-99-small';
import {
  fieldSerializer,
  BigIntegerSerializer,
} from '@cardstack/runtime-common';

function validate(value: string | null): string | null {
  if (!value) {
    return null;
  }

  try {
    BigInt(value);
  } catch (error: any) {
    return 'Enter a whole number, such as 42.';
  }
  return null;
}

function deserializeForUI(value: string | null): bigint | null {
  const validationError = validate(value);
  if (validationError) {
    return null;
  }

  return BigIntegerSerializer.deserializeSync(value);
}

class View extends Component<typeof BigIntegerField> {
  <template>{{BigIntegerSerializer.serialize @model}}</template>
}

class Edit extends Component<typeof BigIntegerField> {
  <template>
    <div class='big-integer-edit'>
      <Input
        @value={{this.textInputValidator.asString}}
        @onInput={{this.textInputValidator.onInput}}
        @invalid={{this.textInputValidator.isInvalid}}
        @errorMessage={{this.textInputValidator.errorMessage}}
        @announceErrors={{true}}
        @disabled={{not @canEdit}}
        {{ignoredByPasswordManagers}}
        data-test-big-integer-input
      />
    </div>
    <style scoped>
      .big-integer-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      /* an invalid entry stays red while focused */
      .big-integer-edit:has([aria-invalid='true']) {
        --ring: var(--destructive-ink);
      }
    </style>
  </template>

  textInputValidator: TextInputValidator<bigint> = new TextInputValidator(
    () => this.args.model,
    (inputVal) => this.args.set(inputVal),
    deserializeForUI,
    BigIntegerSerializer.serialize,
    validate,
  );
}

export default class BigIntegerField extends FieldDef {
  static displayName = 'BigInteger';
  static icon = Number99SmallIcon;
  static [primitive]: bigint;
  static [fieldSerializer] = 'big-integer';
  static embedded = View;
  static atom = View;
  static edit = Edit;

  // CS-10786: serialize the bigint to a decimal string and escape it — the
  // leading `-` of a negative value would otherwise look like a bullet
  // marker at line start.
  static markdown = class Markdown extends Component<typeof this> {
    get text() {
      let value = this.args.model;
      if (value == null) {
        return '';
      }
      return markdownEscape(BigIntegerSerializer.serialize(value));
    }
    <template>{{this.text}}</template>
  };
}

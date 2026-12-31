import { primitive, Component, useIndexBasedKey, FieldDef } from './card-api';
import { BoxelInput } from '@cardstack/boxel-ui/components';
import { TextInputValidator } from './text-input-validator';
import { not } from '@cardstack/pretui/helpers';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { ignoredByPasswordManagers } from './components/password-managers';
import CurrencyEthereum from '@cardstack/boxel-icons/currency-ethereum';
import {
  fieldSerializer,
  EthereumAddressSerializer,
} from '@cardstack/runtime-common';

function deserializeForUI(value: string | null): string | null {
  const validationError = EthereumAddressSerializer.validate(value);
  if (validationError) {
    return null;
  }

  return EthereumAddressSerializer.deserializeSync(value);
}

class View extends Component<typeof EthereumAddressField> {
  <template>{{@model}}</template>
}

class Edit extends Component<typeof EthereumAddressField> {
  <template>
    <BoxelInput
      @value={{this.textInputValidator.asString}}
      @onInput={{this.textInputValidator.onInput}}
      @errorMessage={{this.textInputValidator.errorMessage}}
      @state={{if this.textInputValidator.isInvalid 'invalid' 'none'}}
      @disabled={{not @canEdit}}
      {{ignoredByPasswordManagers}}
    />
  </template>

  textInputValidator: TextInputValidator<string> = new TextInputValidator(
    () => this.args.model,
    (inputVal) => this.args.set(inputVal),
    deserializeForUI,
    EthereumAddressSerializer.serialize,
    EthereumAddressSerializer.validate,
  );
}

export default class EthereumAddressField extends FieldDef {
  static displayName = 'EthereumAddress';
  static icon = CurrencyEthereum;
  static [primitive]: string;
  static [fieldSerializer] = 'ethereum-address';
  static [useIndexBasedKey]: never;
  static embedded = View;
  static atom = View;
  static edit = Edit;

  // CS-10786: addresses are hex strings (`0x...`) — no metacharacters in the
  // typical output, but pass through `markdownEscape` defensively so an
  // invalid or future-format value can't escape into surrounding markdown.
  static markdown = class Markdown extends Component<typeof this> {
    get text() {
      return markdownEscape(this.args.model);
    }
    <template>{{this.text}}</template>
  };
}

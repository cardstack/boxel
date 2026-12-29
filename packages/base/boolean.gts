import {
  primitive,
  Component,
  useIndexBasedKey,
  FieldDef,
  emptyValue,
} from './card-api';
import { Switch } from '@cardstack/pretui/components/switch';
import { not } from '@cardstack/pretui/helpers';
import ToggleLeftIcon from '@cardstack/boxel-icons/toggle-left';
import { fieldSerializer } from '@cardstack/runtime-common';
import { startCase } from 'lodash-es';

class View extends Component<typeof BooleanField> {
  <template>{{@model}}</template>

  get fieldName() {
    if (typeof this.args.fieldName === 'string') {
      return this.args.fieldName;
    }
    return undefined;
  }
}

export default class BooleanField extends FieldDef {
  static displayName = 'Boolean';
  static icon = ToggleLeftIcon;
  static [primitive]: boolean;
  static [fieldSerializer] = 'boolean';
  static [useIndexBasedKey]: never;

  static [emptyValue] = false;

  static embedded = View;
  static atom = View;

  // CS-10786: emit `true`/`false` literally. The primitive is already safe
  // (neither `true` nor `false` is a markdown metacharacter), and `null`/
  // `undefined` resolves to empty string.
  static markdown = class Markdown extends Component<typeof this> {
    get text() {
      return this.args.model == null ? '' : String(this.args.model);
    }
    <template>{{this.text}}</template>
  };

  static edit = class Edit extends Component<typeof this> {
    // The card shows the field's label in a container that isn't a <label>,
    // so the switch is named after its field in the same words.
    get label() {
      return typeof this.args.fieldName === 'string'
        ? startCase(this.args.fieldName)
        : 'Boolean field';
    }
    <template>
      <Switch
        @checked={{if @model true false}}
        @onCheckedChange={{@set}}
        @disabled={{not @canEdit}}
        @label={{this.label}}
        data-test-boolean-switch={{@fieldName}}
      />
    </template>
  };
}

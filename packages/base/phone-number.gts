import {
  primitive,
  contains,
  field,
  Component,
  FieldDef,
  StringField,
} from './card-api';
import NumberField from './number';

import { Chip } from '@cardstack/pretui/components/chip';
import { PhoneInput } from '@cardstack/pretui/components/phone-input';
import { Select } from '@cardstack/pretui/components/select';
import { not } from '@cardstack/pretui/helpers';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { ignoredByPasswordManagers } from './components/password-managers';
import { fieldSerializer, PhoneSerializer } from '@cardstack/runtime-common';
import { markdownLink } from './markdown-helpers';

import PhoneIcon from '@cardstack/boxel-icons/phone';
import { startCase } from 'lodash-es';

import { parsePhoneNumber } from 'awesome-phonenumber';

function deserializeForUI(value: string | null): string | null {
  return PhoneSerializer.deserializeSync(value);
}

function parseForDisplay(value: string | null) {
  let normalized = PhoneSerializer.deserializeSync(value);
  if (!normalized) {
    return null;
  }

  return parsePhoneNumber(normalized);
}

class Edit extends Component<typeof PhoneNumberField> {
  // PhoneInput reports an entry as E.164 once it is a valid number, and as
  // typed until then. An entry that doesn't normalize isn't stored.
  private storeEntry = (value: string) => {
    if (!value) {
      this.args.set(null);
      return;
    }
    let normalized = deserializeForUI(value);
    if (normalized && this.args.model !== normalized) {
      this.args.set(normalized);
    }
  };

  <template>
    <div class='phone-field-edit'>
      <PhoneInput
        @value={{if @model @model ''}}
        @onInput={{this.storeEntry}}
        @disabled={{not @canEdit}}
        {{ignoredByPasswordManagers}}
        data-test-phone-input
      />
    </div>
    <style scoped>
      .phone-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      /* an invalid entry stays red while focused */
      .phone-field-edit:has([aria-invalid='true']) {
        --ring: var(--destructive-ink);
      }
    </style>
  </template>
}

export default class PhoneNumberField extends FieldDef {
  static displayName = 'Phone Number';
  static icon = PhoneIcon;
  static [primitive]: string;
  static [fieldSerializer] = 'phone';

  static edit = Edit;

  static atom = class Atom extends Component<typeof PhoneNumberField> {
    <template>
      {{#if this.parsed.number}}
        <span class='phone-atom'>
          <PhoneIcon width='20' height='20' class='icon' aria-hidden='true' />
          <a href={{this.parsed.number.rfc3966}}>
            {{this.parsed.number.international}}
          </a>
        </span>
      {{else}}
        <em>None</em>
      {{/if}}
      <style scoped>
        .phone-atom {
          display: flex;
          align-items: center;
          gap: var(--boxel-sp-3xs);
          min-width: 0;
        }
        .icon {
          flex: none;
          width: var(--entity-display-icon-size, var(--boxel-icon-sm));
          height: var(--entity-display-icon-size, var(--boxel-icon-sm));
          color: var(--muted-foreground);
        }
        a {
          min-width: 0;
          overflow-wrap: break-word;
        }
        a:hover {
          text-decoration: underline;
          color: inherit;
        }
      </style>
    </template>

    get parsed() {
      if (!parsePhoneNumber) {
        return null;
      }
      return parseForDisplay(this.args.model);
    }
  };

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      {{#if this.parsed}}
        {{this.parsed}}
      {{else}}
        <em>None</em>
      {{/if}}
    </template>

    get parsed() {
      if (!parsePhoneNumber) {
        return null;
      }
      let parsed = parseForDisplay(this.args.model);
      return parsed?.number?.international ?? null;
    }
  };

  // CS-10786: emit a markdown link `[formatted number](tel:+E164)` when the
  // value parses, otherwise escape the raw text. `markdownLink` handles text
  // escaping and URL-encoding for us.
  static markdown = class Markdown extends Component<typeof this> {
    get text() {
      let value = this.args.model;
      if (value == null || value === '') {
        return '';
      }
      let parsed = parseForDisplay(value);
      if (parsed?.number?.international && parsed?.number?.rfc3966) {
        return markdownLink(parsed.number.international, parsed.number.rfc3966);
      }
      return markdownEscape(value);
    }
    <template>{{this.text}}</template>
  };
}

class PhoneNumberTypeEdit extends Component<typeof PhoneNumberType> {
  // Select's options carry string values, so each type is keyed by its label.
  options = PhoneNumberType.values.map(({ label }) => ({
    value: label,
    label,
  }));

  get fieldLabel() {
    return this.args.fieldName ? startCase(this.args.fieldName) : 'Type';
  }

  onSelect = (label: string) => {
    let type = PhoneNumberType.values.find((t) => t.label === label);
    if (type) {
      this.args.model.label = type.label;
      this.args.model.index = type.index;
    }
  };

  <template>
    <div class='phone-type-edit'>
      <Select
        @options={{this.options}}
        @value={{@model.label}}
        @onValueChange={{this.onSelect}}
        @placeholder='Select phone number type'
        @label={{this.fieldLabel}}
        @disabled={{not @canEdit}}
        data-test-phone-number-type
      />
    </div>
    <style scoped>
      .phone-type-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export class PhoneNumberType extends FieldDef {
  static displayName = 'Phone Number Type';
  static values = [
    { index: 0, label: 'Mobile' },
    { index: 1, label: 'Home' },
    { index: 2, label: 'Work' },
  ];
  @field index = contains(NumberField);
  @field label = contains(StringField);
  static edit = PhoneNumberTypeEdit;
}

export class ContactPhoneNumber extends FieldDef {
  @field phoneNumber = contains(PhoneNumberField);
  @field type = contains(PhoneNumberType);

  static atom = class Atom extends Component<typeof ContactPhoneNumber> {
    <template>
      {{#if @model.phoneNumber}}
        <span class='contact-phone-atom'>
          <@fields.phoneNumber />
          {{#if @model.type.label}}
            <Chip
              @label={{@model.type.label}}
              @dot={{false}}
              data-test-phone-number-type-tag
            />
          {{/if}}
        </span>
      {{/if}}
      <style scoped>
        .contact-phone-atom {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: var(--boxel-sp-3xs);
        }
      </style>
    </template>
  };

  static embedded = class Embedded extends Component<
    typeof ContactPhoneNumber
  > {
    <template><@fields.phoneNumber @format='embedded' /></template>
  };
}

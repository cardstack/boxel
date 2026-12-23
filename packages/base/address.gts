import { fn, get } from '@ember/helper';
import { action } from '@ember/object';
import { getField } from '@cardstack/runtime-common';
import { contains, field, Component, FieldDef } from './card-api';
import StringField from './string';
import CountryField from './country';
import MapPinIcon from '@cardstack/boxel-icons/map-pin';
import { startCase } from 'lodash-es';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { not } from '@cardstack/pretui/helpers';
import { EntityDisplay } from '@cardstack/pretui/components/entity-display';
import { Field } from '@cardstack/pretui/components/field';
import { Fieldset } from '@cardstack/pretui/components/fieldset';
import { Input } from '@cardstack/pretui/components/input';
import { ignoredByPasswordManagers } from './components/password-managers';

function getAddressRows(
  addressLine1: string | undefined,
  addressLine2: string | undefined,
  city: string | undefined,
  state: string | undefined,
  postalCode: string | undefined,
  countryCode: string | undefined,
  poBoxNumber: string | undefined,
): string[] {
  return [
    poBoxNumber ? [`PO Box: ${poBoxNumber}`] : [],
    addressLine1 ? [addressLine1] : [],
    addressLine2 ? [addressLine2] : [],
    [city, state, postalCode].filter(Boolean),
    countryCode ? [countryCode] : [],
  ]
    .filter(Boolean)
    .filter((r) => r.length > 0)
    .map((r) => r.join(', '));
}

class Atom extends Component<typeof AddressField> {
  get label() {
    return (
      [this.args.model?.city, this.args.model?.country?.code]
        .filter(Boolean)
        .join(', ') ||
      this.args.model?.fullAddress ||
      ''
    );
  }
  <template>
    <EntityDisplay @title={{this.label}}>
      <:visual>
        {{! decorative: the title beside it names the address }}
        <MapPinIcon aria-hidden='true' />
      </:visual>
    </EntityDisplay>
  </template>
}

type Part =
  | 'addressLine1'
  | 'addressLine2'
  | 'city'
  | 'state'
  | 'postalCode'
  | 'country'
  | 'poBoxNumber';

// The parts in the order the fields are declared, as the default edit template
// would show them.
const PARTS: { key: Part; label: string }[] = [
  { key: 'addressLine1', label: 'Address Line 1' },
  { key: 'addressLine2', label: 'Address Line 2' },
  { key: 'city', label: 'City' },
  { key: 'state', label: 'State' },
  { key: 'postalCode', label: 'Postal Code' },
  { key: 'country', label: 'Country' },
  { key: 'poBoxNumber', label: 'PO Box Number' },
];

// The fields this template lays out itself. Any other field, such as one a
// subclass adds, follows them with its own edit component, as the default edit
// template would show it.
const OWN_FIELDS = new Set([
  'id',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'postalCode',
  'country',
  'poBoxNumber',
  'fullAddress',
]);

class Edit extends Component<typeof AddressField> {
  @action setPart(key: Part, value: string) {
    this.args.model[key as Exclude<Part, 'country'>] = value;
  }

  // A part that is still a stored string gets a text input. The country, and
  // a part a subclass redeclares as another field type or as a computed, use
  // their own component, which shows a computed read-only.
  isText = (key: Part) => {
    let model = this.args.model;
    if (!model) {
      return true;
    }
    let part = getField(model, key);
    return part?.card === StringField && !part.computeVia;
  };

  // The group takes the field's own name, as the card's label shows it.
  get legend() {
    return this.args.fieldName ? startCase(this.args.fieldName) : 'Address';
  }

  isOwnField = (key: string) => OWN_FIELDS.has(key);
  labelFor = (key: string) => startCase(key);

  <template>
    <Fieldset
      @legend={{this.legend}}
      @hideLegend={{true}}
      @disabled={{not @canEdit}}
      class='address-edit'
    >
      {{#each PARTS as |part|}}
        {{#if (this.isText part.key)}}
          <Field
            @label={{part.label}}
            @reserveMessage={{false}}
            data-test-field={{part.key}}
          >
            <:default as |controlId|>
              <Input
                @controlId={{controlId}}
                @value={{get @model part.key}}
                @onInput={{fn this.setPart part.key}}
                @disabled={{not @canEdit}}
                {{ignoredByPasswordManagers}}
              />
            </:default>
          </Field>
        {{else}}
          <Field
            @label={{part.label}}
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field={{part.key}}
          >
            {{! the editor renders inside the field's own wrapper, which would
                otherwise shrink to the editor's width }}
            <div class='part'>
              {{#let (get @fields part.key) as |PartField|}}
                <PartField />
              {{/let}}
            </div>
          </Field>
        {{/if}}
      {{/each}}
      <Field
        @label='Full Address'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='fullAddress'
      >
        {{@model.fullAddress}}
      </Field>
      {{#each-in @fields as |key PartField|}}
        {{#unless (this.isOwnField key)}}
          <Field
            @label={{this.labelFor key}}
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field={{key}}
          >
            <div class='part'>
              <PartField />
            </div>
          </Field>
        {{/unless}}
      {{/each-in}}
    </Fieldset>
    <style scoped>
      .address-edit {
        /* the app's full control size, as the country picker has */
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
        /* the default field edit template's gap between parts */
        --pretui-fieldset-gap: var(--boxel-sp-lg);
      }
      .part {
        justify-self: stretch;
      }
    </style>
  </template>
}

export default class AddressField extends FieldDef {
  static displayName = 'Address';
  static icon = MapPinIcon;
  @field addressLine1 = contains(StringField);
  @field addressLine2 = contains(StringField);
  @field city = contains(StringField);
  @field state = contains(StringField);
  @field postalCode = contains(StringField);
  @field country = contains(CountryField);
  @field poBoxNumber = contains(StringField);
  @field fullAddress = contains(StringField, {
    computeVia: function (this: AddressField) {
      let rows = getAddressRows(
        this.addressLine1,
        this.addressLine2,
        this.city,
        this.state,
        this.postalCode,
        this.country?.name,
        this.poBoxNumber,
      );
      return rows.join(', ');
    },
  });

  static embedded = class Embedded extends Component<typeof this> {
    get addressRows() {
      return getAddressRows(
        this.args.model.addressLine1,
        this.args.model.addressLine2,
        this.args.model.city,
        this.args.model.state,
        this.args.model.postalCode,
        this.args.model.country?.name,
        this.args.model.poBoxNumber,
      );
    }

    <template>
      <address>
        {{#each this.addressRows as |r|}}
          <div>
            {{r}}
          </div>
        {{/each}}
      </address>
    </template>
  };

  static atom = Atom;
  static edit = Edit;

  // CS-10786: emit the address as a CommonMark hard-break-delimited block so
  // downstream consumers preserve line structure. Each logical row is
  // markdown-escaped individually so e.g. a `#` in an apartment label
  // doesn't become a heading.
  static markdown = class Markdown extends Component<typeof AddressField> {
    get text() {
      let rows = getAddressRows(
        this.args.model?.addressLine1,
        this.args.model?.addressLine2,
        this.args.model?.city,
        this.args.model?.state,
        this.args.model?.postalCode,
        this.args.model?.country?.name,
        this.args.model?.poBoxNumber,
      );
      if (rows.length === 0) {
        return '';
      }
      // Two-space-then-newline = CommonMark hard break, matching the
      // TextAreaField markdown convention.
      return rows.map((r) => markdownEscape(r)).join('  \n');
    }
    <template>{{this.text}}</template>
  };
}

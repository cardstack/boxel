import { GridContainer } from '@cardstack/boxel-ui/components';

import {
  contains,
  linksTo,
  linksToMany,
  field,
  Component,
  CardDef,
  FieldDef,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

import { Person } from './person';
import { Pet } from './pet';
import { bxl, jq } from '@cardstack/bxl';

export class PetPerson extends CardDef {
  static displayName = 'Pet Person';
  @field firstName = contains(StringField);
  @field friend = linksTo(Person);
  @field pets = linksToMany(Pet, { searchable: true });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`"\(js_string(.firstName)) Pet Person"`),
  });
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`"A person with pets"`),
  });
  @field cardThumbnailURL = contains(StringField, {
    computeVia: bxl(jq`null`),
  });

  static fitted = class Fitted extends Component<typeof this> {
    <template>
      <GridContainer>
        <h3><@fields.firstName /></h3>
        Pets:
        <@fields.pets />
        Friend:
        <@fields.friend />
      </GridContainer>
    </template>
  };
}

export class PetPersonField extends FieldDef {
  @field firstName = contains(StringField);
  @field friend = linksTo(Person);
  @field pets = linksToMany(Pet, { searchable: true });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`"\(js_string(.firstName)) Pet Person"`),
  });
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`"A person with pets"`),
  });
  @field cardThumbnailURL = contains(StringField, {
    computeVia: bxl(jq`null`),
  });
  static fitted = class Fitted extends Component<typeof this> {
    <template>
      <GridContainer>
        <h3><@fields.firstName /></h3>
        Pets:
        <@fields.pets />
        Friend:
        <@fields.friend />
      </GridContainer>
    </template>
  };
  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <GridContainer>
        <h3><@fields.firstName /></h3>
        Pets:
        <@fields.pets />
        Friend:
        <@fields.friend />
      </GridContainer>
    </template>
  };
}

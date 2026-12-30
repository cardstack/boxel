import {
  contains,
  field,
  CardDef,
  StringField,
} from '@cardstack/base/card-api';
import { bxl, jq } from '@cardstack/bxl';

export class Boat extends CardDef {
  @field name = contains(StringField);
}

export class Captain extends CardDef {
  @field firstName = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.firstName`),
  });

  createEponymousBoat() {
    return new Boat({ name: this.firstName });
  }
}

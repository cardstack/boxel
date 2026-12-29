import {
  contains,
  linksToMany,
  field,
  CardDef,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Friends extends CardDef {
  @field firstName = contains(StringField);
  @field friends = linksToMany(() => Friends, { searchable: 'friends' });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.firstName`),
  });
}

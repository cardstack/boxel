import { contains, linksTo, field, CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Friend extends CardDef {
  @field firstName = contains(StringField);
  @field friend = linksTo(() => Friend, { searchable: true });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.firstName`),
  });
  @field cardDescription = contains(StringField);
  @field cardThumbnailURL = contains(StringField);
}

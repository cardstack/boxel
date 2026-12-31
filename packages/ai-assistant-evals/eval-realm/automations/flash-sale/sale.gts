import { CardDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Sale extends CardDef {
  static displayName = 'Sale';
  @field title = contains(StringField);
  @field discountPercent = contains(NumberField);
  // "active" while the sale runs, "ended" once the sale is over.
  @field status = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`if .title == null then "Untitled sale" else .title end`),
  });
}

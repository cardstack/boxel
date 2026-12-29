import {
  contains,
  field,
  Component,
  CardDef,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class UnusedCard extends CardDef {
  @field firstName = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.firstName`),
  });
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <h1><@fields.firstName /></h1>
    </template>
  };
}

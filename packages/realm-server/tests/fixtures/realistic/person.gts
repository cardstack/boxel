import {
  contains,
  field,
  Component,
  CardDef,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Person extends CardDef {
  static displayName = 'Person';
  @field firstName = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.firstName`),
  });
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <h1 data-test-card><@fields.firstName /></h1>
    </template>
  };
}

export let counter = 0;
export function increment() {
  counter++;
}

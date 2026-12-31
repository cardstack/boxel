import {
  contains,
  field,
  CardDef,
  containsMany,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

import { PaymentMethod } from './payment-method';
import { bxl, jq } from '@cardstack/bxl';

export class Vendor extends CardDef {
  @field name = contains(StringField);
  @field paymentMethods = containsMany(PaymentMethod);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.name`),
  });
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`"Vendor"`),
  });
}

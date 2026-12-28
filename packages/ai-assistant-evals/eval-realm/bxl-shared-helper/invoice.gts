import { CardDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl } from '@cardstack/bxl';

export class Invoice extends CardDef {
  static displayName = 'Invoice';
  @field number = contains(StringField);
  @field customerName = contains(StringField);
  @field subtotal = contains(NumberField);
  // A percentage, such as 10.
  @field discountPercent = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl`def netOf(amount; pct): amount - amount * pct / 100; netOf(Subtotal; DiscountPercent)`,
  });
}

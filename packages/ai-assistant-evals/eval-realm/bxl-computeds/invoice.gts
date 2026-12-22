import { CardDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { expression, fx } from '@cardstack/bxl';

export class Invoice extends CardDef {
  static displayName = 'Invoice';
  @field number = contains(StringField);
  @field customerName = contains(StringField);
  @field subtotal = contains(NumberField);
  // A percentage, such as 7.5.
  @field taxRate = contains(NumberField);
  @field tax = contains(NumberField, {
    computeVia: expression(fx`ROUND(Subtotal * TaxRate / 100, 2)`),
  });
}
